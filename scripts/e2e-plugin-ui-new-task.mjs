#!/usr/bin/env node
/**
 * Isolated Electron E2E for E2E-PLUGIN-ui-newTask-native-command.
 *
 * Bundles the production preload (`apps/desktop/electron/preload/index.ts`),
 * the production renderer runtime (`apps/desktop/test/fixtures/plugin-ui-new-task-renderer.tsx`)
 * and a main-process harness (`scripts/e2e/plugin-ui-new-task-main.ts`) that
 * runs the production `createApplicationLifecycle` over a real `BrowserWindow`
 * and wires the production `createUiControlInvoker` to its real
 * `deliverApplicationMenuCommand`. Everything runs in a throwaway Electron
 * profile: no user profile, no user desktop session and no running app PID is
 * touched. No Rust host-core or SQLite is started; every invoke channel is
 * stubbed and recorded by the harness.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { isolatedWindowArgs, resolveElectronBinary } from "./e2e/boot.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "apps/desktop/package.json"));
const { build } = require("esbuild");
const { electronBinary } = resolveElectronBinary(root);
const keepArtifacts = process.env.E2E_KEEP_ARTIFACTS === "1";
const scratch = await mkdtemp(join(tmpdir(), "pi-ui-new-task-e2e-"));

const urlAssets = {
  name: "url-assets",
  setup(builder) {
    builder.onResolve({ filter: /\?url$/ }, ({ path, resolveDir }) => ({
      path: join(resolveDir, path.slice(0, -4)),
      namespace: "url-asset",
    }));
    builder.onLoad({ filter: /.*/, namespace: "url-asset" }, async ({ path }) => ({
      contents: `export default ${JSON.stringify("file://" + path.split(String.fromCharCode(92)).join("/"))}`,
      loader: "js",
    }));
  },
};

const common = {
  bundle: true,
  alias: {
    "@pi-desktop/shared": join(root, "packages/shared/src/index.ts"),
    "@pi-desktop/shared/protocol": join(root, "packages/shared/src/protocol.ts"),
    "@pi-desktop/shared/startup-animation": join(root, "packages/shared/src/startup-animation.ts"),
    "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
    "@pi-desktop/plugin-sdk": join(root, "packages/plugin-sdk/src/index.ts"),
    react: join(root, "apps/desktop/node_modules/react"),
    "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
    i18next: join(root, "apps/desktop/node_modules/i18next"),
    "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
  },
  nodePaths: [join(root, "apps/desktop/node_modules")],
  loader: { ".css": "empty", ".png": "dataurl", ".svg": "dataurl" },
  logLevel: "warning",
};

const forbiddenChannel =
  /session\/create|agent\/prompt|session\/append|session\/save|session\/update|session\/delete|message\/append/i;

try {
  await build({
    ...common,
    entryPoints: [join(root, "apps/desktop/test/fixtures/plugin-ui-new-task-renderer.tsx")],
    outfile: join(scratch, "renderer.js"),
    platform: "browser",
    format: "esm",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
    plugins: [urlAssets],
  });
  await build({
    ...common,
    entryPoints: [join(root, "apps/desktop/electron/preload/index.ts")],
    outfile: join(scratch, "preload.cjs"),
    platform: "node",
    format: "cjs",
    external: ["electron"],
  });
  await build({
    ...common,
    entryPoints: [join(root, "scripts/e2e/plugin-ui-new-task-main.ts")],
    outfile: join(scratch, "main.cjs"),
    platform: "node",
    format: "cjs",
    external: ["electron"],
    define: { "import.meta.url": "__harnessModuleUrl" },
    banner: { js: "const __harnessModuleUrl = require('node:url').pathToFileURL(__filename).href;" },
  });
  await writeFile(
    join(scratch, "index.html"),
    '<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="renderer.js"></script>',
  );

  const profile = join(scratch, "profile");
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(
    electronBinary,
    [join(scratch, "main.cjs"), ...isolatedWindowArgs(profile)],
    { env, stdio: ["ignore", "pipe", "pipe"], cwd: scratch },
  );
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (data) => {
      output += data;
    });
  }
  let timedOut = false;
  const killTimer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, 60_000);
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } finally {
    clearTimeout(killTimer);
  }
  assert.equal(timedOut, false, "Electron harness finished within 60s: " + output.slice(-6000));
  assert.equal(code, 0, output.slice(-6000));
  const line = output.split(/\r?\n/).find((entry) => entry.startsWith("UI_NEW_TASK_RESULT "));
  assert.ok(line, output.slice(-6000));
  const result = JSON.parse(line.slice("UI_NEW_TASK_RESULT ".length));

  assert.equal(result.mounted, true, "the production renderer probe mounted");
  assert.equal(result.uiNewTaskTimeoutMs, 10_000);
  assert.equal(result.menuChannel, "pi-desktop/menu/event/command");

  // A: renderer-ready wait times out, then a late ready neither delivers nor focuses.
  const timeout = result.renderReadyTimeout;
  const initialCommands = timeout.before.menuCommands;
  assert.equal(timeout.afterTimeout.outcome.ok, false);
  assert.equal(timeout.afterTimeout.outcome.code, "TIMEOUT");
  assert.equal(timeout.afterTimeout.probe.menuCommands, initialCommands);
  assert.equal(timeout.afterTimeout.probe.activeSessionId, "seed-session");
  assert.equal(timeout.afterTimeout.visible, false, "a timed-out call never shows the window");
  assert.equal(timeout.afterTimeout.minimized, false);
  assert.equal(timeout.afterTimeout.sentDelta, 0);
  assert.equal(timeout.afterTimeout.focusDelta, 0);
  assert.equal(timeout.afterLateReady.probe.menuCommands, initialCommands);
  assert.equal(timeout.afterLateReady.probe.activeSessionId, "seed-session");
  assert.equal(timeout.afterLateReady.visible, false, "a late renderer-ready never shows the window");
  assert.equal(timeout.afterLateReady.sentDelta, 0, "a late renderer-ready receives no newTask");
  assert.equal(timeout.afterLateReady.focusDelta, 0);

  // B: background calls without a trusted user gesture are refused and focus-neutral.
  const background = result.backgroundRefused;
  assert.equal(background.noGesture.ok, false);
  assert.equal(background.noGesture.code, "PERMISSION_DENIED");
  assert.equal(background.falseGesture.ok, false);
  assert.equal(background.falseGesture.code, "PERMISSION_DENIED");
  assert.equal(background.probe.menuCommands, initialCommands);
  assert.equal(background.probe.activeSessionId, "seed-session");
  assert.equal(background.probe.draftActive, false);
  assert.equal(background.visible, false);
  assert.equal(background.minimized, false);
  assert.equal(background.sentDelta, 0);
  assert.equal(background.focusDelta, 0);

  // C: one explicit click restores/shows/focuses the real window and opens the native blank task.
  const click = result.explicitClick;
  assert.deepEqual(click.outcome, { ok: true, value: { ok: true } });
  assert.equal(click.after.activeSessionId, null, "the active session is cleared for the blank task");
  assert.equal(click.after.draftActive, true, "the in-memory New Task draft is active");
  assert.match(click.after.focused, /composer-input/, "the composer input receives focus");
  assert.equal(click.after.messageCount, 0);
  assert.equal(click.after.menuCommands, click.before.menuCommands + 1);
  assert.equal(click.after.lastCommand, "newTask");
  assert.equal(click.visible, true, "the real window is shown");
  assert.equal(click.minimized, false, "the real minimized window is restored");
  assert.ok(click.focusDelta >= 1, "the real window received focus after restore/show/focus");
  assert.deepEqual(click.sent, [
    { channel: result.menuChannel, payload: { command: "newTask" } },
  ]);
  assert.deepEqual(
    click.invokedAfterClick.filter((channel) => forbiddenChannel.test(channel)),
    [],
    "opening the blank task never creates a durable session or sends a message",
  );

  // D: a repeated explicit click delivers again.
  const repeated = result.repeatedClick;
  assert.deepEqual(repeated.outcome, { ok: true, value: { ok: true } });
  assert.equal(repeated.probe.menuCommands, click.after.menuCommands + 1);
  assert.equal(repeated.probe.activeSessionId, null);
  assert.equal(repeated.sentDelta, 1);

  assert.deepEqual(result.profileDatabases, [], "no session/message database is written");
  assert.deepEqual(
    result.sentChannels.filter((channel) => channel !== result.menuChannel),
    [],
    "only the native menu command channel is used",
  );
  assert.deepEqual(
    result.invokedChannels.filter((channel) => forbiddenChannel.test(channel)),
    [],
    "no durable session or message IPC runs during the whole journey",
  );

  console.log("OBSERVED " + JSON.stringify({
    uiNewTaskTimeoutMs: result.uiNewTaskTimeoutMs,
    timeout: timeout.afterTimeout.outcome,
    timeoutSentDelta: timeout.afterTimeout.sentDelta,
    timeoutFocusDelta: timeout.afterTimeout.focusDelta,
    timeoutVisible: timeout.afterTimeout.visible,
    lateReadySentDelta: timeout.afterLateReady.sentDelta,
    lateReadyVisible: timeout.afterLateReady.visible,
    backgroundCodes: [background.noGesture.code, background.falseGesture.code],
    backgroundSentDelta: background.sentDelta,
    backgroundFocusDelta: background.focusDelta,
    clickSent: click.sent,
    clickFocusDelta: click.focusDelta,
    clickVisible: click.visible,
    clickMinimized: click.minimized,
    invokedAfterClick: click.invokedAfterClick,
    repeatedSentDelta: repeated.sentDelta,
    profileDatabases: result.profileDatabases,
  }));
  console.log(
    "PASS E2E-PLUGIN-ui-newTask-native-command: real lifecycle delivery + real preload + production renderer in isolated Electron (timeout no-late-delivery, background refused, explicit click opens blank task without session/message IPC)",
  );
} finally {
  if (keepArtifacts) console.log("kept artifacts:", scratch);
  else await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
}
