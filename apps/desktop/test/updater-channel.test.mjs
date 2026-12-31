/**
 * Release-channel selection (#2846).
 *
 * The channel decides which GitHub feed the updater follows: `stable` keeps the
 * historical "latest published release" discovery, `beta` allows prereleases.
 * These tests pin the parts a regression would silently break:
 *
 *  - the provider configuration each channel installs, including the downgrade
 *    flag electron-updater's `channel` setter turns on by itself;
 *  - the discovery the user sees after switching, and what happens to a notice
 *    or a download the previous channel produced;
 *  - the persisted setting, which is the only channel source across restarts.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { dirname, join } from "node:path";
import { createRequire, register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
register(pathToFileURL(join(here, "helpers/updater-module-stubs.mjs")));

const { AppUpdaterController } = await import("../electron/main/updater.ts");

const releaseDate = "2026-12-10T00:00:00.000Z";

function updateInfo(version) {
  return { version, files: [], path: "", sha512: "", releaseDate };
}

/**
 * Stands in for electron-updater. It mirrors the two behaviors the controller
 * depends on: the provider only offers prereleases when `allowPrerelease` is
 * set, and assigning `channel` forces `allowDowngrade = true`.
 */
class ChannelAwareUpdater extends EventEmitter {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  allowPrerelease = false;
  allowDowngrade = false;
  logger = null;
  nextVersion = "0.16.1";
  checkCalls = 0;
  downloadStarts = [];
  cancellations = [];
  finishCancellation = (finish) => finish();
  #channel = null;

  get channel() {
    return this.#channel;
  }

  set channel(value) {
    if (this.#channel != null && (typeof value !== "string" || value.length === 0)) {
      throw new Error(`Channel must be a string, but got: ${value}`);
    }
    this.#channel = value;
    this.allowDowngrade = true;
  }

  async checkForUpdates() {
    this.checkCalls += 1;
    this.emit("checking-for-update");
    const info = updateInfo(this.nextVersion);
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
    return {
      updateInfo: info,
      cancellationToken,
      downloadPromise: download?.promise ?? null,
    };
  }

  async downloadUpdate() {
    return [];
  }

  quitAndInstall() {}
}

function createController({ updater, settings = {} }) {
  const sent = [];
  const controller = new AppUpdaterController({
    logger: { app: () => {} },
    send: (channel, payload) => sent.push({ channel, payload }),
    currentVersion: "0.16.0",
    platform: "darwin",
    isPackaged: true,
    autoUpdater: updater,
    readUpdateSettings: async () => settings,
  });
  return { controller, sent };
}

test("a fresh install follows the stable channel", (context) => {
  const updater = new ChannelAwareUpdater();
  const { controller } = createController({ updater });
  context.after(() => controller.dispose());

  assert.equal(controller.getState().channel, "stable");
  assert.equal(updater.allowPrerelease, false);
  assert.equal(updater.channel, "latest");
  assert.equal(updater.allowDowngrade, false);
});

test("the stored beta channel allows prereleases without allowing downgrades", async (context) => {
  const updater = new ChannelAwareUpdater();
  updater.nextVersion = "0.16.1-beta.2";
  const { controller } = createController({
    updater,
    settings: { updatePreference: "manual", updateChannel: "beta" },
  });
  context.after(() => controller.dispose());

  const state = await controller.check();

  assert.equal(state.channel, "beta");
  assert.equal(state.status, "available");
  assert.equal(state.availableVersion, "0.16.1-beta.2");
  assert.equal(updater.allowPrerelease, true);
  assert.equal(updater.channel, "beta");
  // The setter above is what electron-updater does; the controller must undo it.
  assert.equal(updater.allowDowngrade, false);
});

// Exercise the installed provider, including its platform filenames and HTTP
// error classification. Only the GitHub responses are simulated.
const requireUpdater = createRequire(import.meta.resolve("electron-updater/package.json"));
const { AppUpdater } = requireUpdater("./out/AppUpdater.js");
const { GitHubProvider } = requireUpdater("./out/providers/GitHubProvider.js");
const { HttpError } = requireUpdater("builder-util-runtime");

function githubPreview(context, tags, assets) {
  const updater = new AppUpdater(null, {
    isPackaged: true,
    version: "0.16.0",
    whenReady: async () => {},
  });
  updater.stagingUserIdPromise = { value: Promise.resolve("test") };
  const root = "/test/app/releases";
  const entries = tags.map((tag) =>
    `<entry><link href="https://github.com${root}/tag/${tag}"/>` +
    `<title>${tag}</title><content>Notes for ${tag}</content></entry>`,
  );
  const executor = {
    async request({ path }) {
      if (path === `${root}.atom`) return `<feed>${entries.join("")}</feed>`;
      const asset = assets[path.slice(`${root}/download/`.length)];
      if (asset instanceof Error) throw asset;
      if (asset == null) throw new HttpError(404, "Not Found");
      return asset;
    },
  };
  const provider = new GitHubProvider(
    { owner: "test", repo: "app" },
    updater,
    { platform: "darwin", executor },
  );
  updater.clientPromise = Promise.resolve(provider);
  const { controller } = createController({
    updater,
    settings: { updatePreference: "manual", updateChannel: "beta" },
  });
  context.after(() => controller.dispose());
  return { controller, provider, updater };
}

function manifest(version) {
  return `version: ${version}\nfiles: [{url: app.zip, sha512: test}]\n`;
}

test("preview skips unfinished tags and picks up the newest one once published", async (context) => {
  const tags = ["v0.16.1-beta.3", "v0.16.1-beta.2", "v0.16.1-beta.1"];
  const assets = { "v0.16.1-beta.1/latest-mac.yml": manifest("0.16.1-beta.1") };
  const { controller, provider, updater } = githubPreview(context, tags, assets);
  let info;
  updater.once("update-available", (value) => {
    info = value;
  });

  const state = await controller.check({ manual: true });
  assert.equal(state.status, "available");
  assert.equal(state.availableVersion, "0.16.1-beta.1");
  assert.equal(info.releaseName, "v0.16.1-beta.1");
  assert.equal(info.releaseNotes, "Notes for v0.16.1-beta.1");
  assert.equal(
    provider.resolveFiles(info)[0].url.pathname,
    "/test/app/releases/download/v0.16.1-beta.1/app.zip",
  );

  assets["v0.16.1-beta.3/latest-mac.yml"] = manifest("0.16.1-beta.3");
  assert.equal((await controller.check({ manual: true })).availableVersion, "0.16.1-beta.3");
});

for (const version of ["0.16.1", "0.16.2-beta.1"]) {
  test(`preview skips an unfinished stable tag and offers ${version}`, async (context) => {
    const tags = ["v0.16.2", `v${version}`];
    const { controller } = githubPreview(context, tags, {
      [`v${version}/latest-mac.yml`]: manifest(version),
    });

    const state = await controller.check({ manual: true });
    assert.equal(state.status, "available");
    assert.equal(state.availableVersion, version);
  });
}

test("preview keeps the missing manifest error if no release is ready", async (context) => {
  const { controller } = githubPreview(context, ["v0.16.2", "v0.16.2-beta.1"], {});
  await assert.rejects(controller.check({ manual: true }), {
    code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND",
  });
  assert.equal(controller.getState().status, "error");
});

test("preview does not skip failed requests or invalid manifests", async (context) => {
  const tags = ["v0.16.2-beta.1", "v0.16.1"];
  const assets = {
    "v0.16.2-beta.1/beta-mac.yml": new HttpError(403, "Forbidden"),
    "v0.16.1/latest-mac.yml": manifest("0.16.1"),
  };
  const { controller } = githubPreview(context, tags, assets);
  await assert.rejects(controller.check({ manual: true }), { statusCode: 403 });

  delete assets["v0.16.2-beta.1/beta-mac.yml"];
  assets["v0.16.2-beta.1/latest-mac.yml"] = "version: [";
  await assert.rejects(controller.check({ manual: true }), {
    code: "ERR_UPDATER_INVALID_UPDATE_INFO",
  });

  delete assets["v0.16.2-beta.1/latest-mac.yml"];
  assert.equal((await controller.check({ manual: true })).availableVersion, "0.16.1");
});

test("switching to beta drops the stable notice and discovers again", async (context) => {
  const updater = new ChannelAwareUpdater();
  const { controller, sent } = createController({
    updater,
    settings: { updatePreference: "manual" },
  });
  context.after(() => controller.dispose());

  await controller.check();
  assert.equal(controller.getState().availableVersion, "0.16.1");

  updater.nextVersion = "0.16.2-beta.1";
  await controller.setChannel("beta");

  const state = controller.getState();
  assert.equal(state.channel, "beta");
  assert.equal(state.availableVersion, "0.16.2-beta.1");
  assert.equal(updater.checkCalls, 2);
  assert.equal(updater.allowPrerelease, true);
  assert.equal(updater.channel, "beta");
  assert.equal(updater.allowDowngrade, false);
  // The stable discovery is not carried over: the switch publishes an idle
  // state for the new channel before the fresh check reports its own result.
  assert.ok(
    sent.some(({ payload }) => payload.channel === "beta" && payload.status === "idle"),
  );
});

test("switching back to stable restores the latest feed and keeps a staged installer", async (context) => {
  const updater = new ChannelAwareUpdater();
  updater.nextVersion = "0.16.1-beta.2";
  const { controller } = createController({
    updater,
    settings: { updateChannel: "beta" },
  });
  context.after(() => controller.dispose());

  await controller.check();
  assert.equal(controller.getState().status, "downloading");
  updater.emit("update-downloaded", updateInfo("0.16.1-beta.2"));
  assert.equal(controller.getState().status, "downloaded");

  await controller.setChannel("stable");

  const state = controller.getState();
  assert.equal(state.channel, "stable");
  // A staged installer stays actionable; the feed it came from is not a reason
  // to throw away a download the user may still install.
  assert.equal(state.status, "downloaded");
  assert.equal(state.availableVersion, "0.16.1-beta.2");
  assert.equal(updater.allowPrerelease, false);
  assert.equal(updater.channel, "latest");
  assert.equal(updater.allowDowngrade, false);
  assert.equal(updater.checkCalls, 1);
});

test("a download that is already running survives a channel switch", async (context) => {
  const updater = new ChannelAwareUpdater();
  const { controller } = createController({ updater });
  context.after(() => controller.dispose());

  await controller.check();
  assert.equal(controller.getState().status, "downloading");

  await controller.setChannel("beta");

  const state = controller.getState();
  assert.equal(state.channel, "beta");
  assert.equal(state.status, "downloading");
  assert.deepEqual(updater.cancellations, []);
  assert.equal(updater.allowPrerelease, true);
  // The running download owns the current state; the channel applies from the
  // next check instead of throwing the transfer away.
  assert.equal(updater.checkCalls, 1);
});

test("a channel switch abandons the download the old channel just started", async (context) => {
  const updater = new ChannelAwareUpdater();
  const entered = Promise.withResolvers();
  const released = Promise.withResolvers();
  const originalCheck = updater.checkForUpdates.bind(updater);
  let calls = 0;
  // The feed request starts, then answers only after the user picked the new
  // channel — the stale result is what the controller has to survive. The new
  // channel's own feed then reports a prerelease.
  updater.checkForUpdates = async () => {
    calls += 1;
    updater.emit("checking-for-update");
    entered.resolve();
    if (calls > 1) return originalCheck();
    await released.promise;
    const stale = await originalCheck();
    updater.nextVersion = "0.16.2-beta.1";
    return stale;
  };
  const { controller } = createController({ updater });
  context.after(() => controller.dispose());

  const checking = controller.check();
  await entered.promise;
  assert.equal(controller.getState().status, "checking");
  const switching = controller.setChannel("beta");
  released.resolve();
  await checking;
  await switching;
  // electron-updater runs one check at a time, so the switch waits for the
  // stale one, cancels the download it started on the previous channel, and
  // asks the new channel for its own answer.
  assert.deepEqual(updater.cancellations, ["0.16.1"]);
  assert.deepEqual(updater.downloadStarts, ["0.16.1", "0.16.2-beta.1"]);
  assert.equal(updater.checkCalls, 2);
  const state = controller.getState();
  assert.equal(state.channel, "beta");
  assert.equal(state.status, "downloading");
  assert.equal(state.availableVersion, "0.16.2-beta.1");
});

test("an unknown channel is ignored", async (context) => {
  const updater = new ChannelAwareUpdater();
  const { controller } = createController({ updater });
  context.after(() => controller.dispose());

  await controller.setChannel("nightly");

  assert.equal(controller.getState().channel, "stable");
  assert.equal(updater.allowPrerelease, false);
  assert.equal(updater.channel, "latest");
  assert.equal(updater.checkCalls, 0);
});

test("an invalid stored channel falls back to stable", async (context) => {
  const updater = new ChannelAwareUpdater();
  const { controller } = createController({
    updater,
    settings: { updatePreference: "manual", updateChannel: "nightly" },
  });
  context.after(() => controller.dispose());

  await controller.check();

  assert.equal(controller.getState().channel, "stable");
  assert.equal(updater.allowPrerelease, false);
  assert.equal(updater.channel, "latest");
});
