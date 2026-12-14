import {
  readMainSource,
  readMainModule,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";

const mainSource = await readMainSource();
const closeBehaviorSource = await readMainModule("bootstrap/close-behavior.ts");
const windowSource = await readMainModule("bootstrap/window.ts");
const shutdownSource = await readMainModule("bootstrap/shutdown.ts");

test("one tray owns both minimize-to-tray and close-to-tray", () => {
  // D216's tray and D210's close-to-tray tray are the same icon. A second
  // creator would resolve its own icon path and register its own click
  // handler, so the two features would drift apart the moment either changed.
  assert.doesNotMatch(mainSource, /function createTrayIcon\b/);
  assert.doesNotMatch(mainSource, /function revealMainWindow\b/);
  assert.match(mainSource, /function createTray\(\)/);
  assert.match(mainSource, /function trayIconPath\(\)/);
  assert.match(mainSource, /function restoreMainWindow\(\)/);
});

test("the tray icon resolves through the packaged resource path", () => {
  // A hardcoded `app.getAppPath()/build/icon.png` exists only in development;
  // packaged builds ship it as `tray-icon.png` under `process.resourcesPath`.
  assert.doesNotMatch(
    mainSource,
    /join\(app\.getAppPath\(\), "build", "icon\.png"\)/,
  );
  assert.match(mainSource, /app\.isPackaged\s*\n?\s*\?\s*process\.resourcesPath/);
});

test("Windows and Linux trays use the cropped tray asset in every build", () => {
  // icon.png keeps transparent margins for the app icon; in a 16-32px tray
  // slot they shrink the mark below its neighbors (issue #2818).
  const desktopRoot = new URL("../", import.meta.url);
  const packageJson = JSON.parse(readFileSync(new URL("package.json", desktopRoot), "utf8"));
  const trayResource = packageJson.build.extraResources.find((entry) => entry.to === "tray-icon.png");
  assert.equal(trayResource?.from, "build/tray-icon.png");
  assert.ok(existsSync(new URL("build/tray-icon.png", desktopRoot)));
  const devElectron = readFileSync(new URL("../../scripts/dev-electron.mjs", desktopRoot), "utf8");
  assert.match(devElectron, /trayIconPath: join\(DESKTOP_ROOT, "build", "tray-icon\.png"\)/);
  assert.doesNotMatch(mainSource, /"icon\.png"/);
});

test("choosing quit never destroys the resident tray", () => {
  // The tray is the only way back from a minimized (hidden) window, so
  // switching close behavior away from "tray" must leave it alone.
  const apply = closeBehaviorSource.slice(
    closeBehaviorSource.indexOf("const applyCloseBehavior"),
  );
  const body = apply.slice(0, apply.indexOf("\n}\n") + 2);
  assert.match(body, /if \(next === "tray"\) createTray\(\)/);
  assert.doesNotMatch(body, /tray\.destroy\(\)/);
});

test("Windows/Linux minimize stays in the taskbar while macOS may hide to tray", () => {
  const minimize = windowSource.slice(windowSource.indexOf('window.on("minimize"'));
  const body = minimize.slice(0, minimize.indexOf("});") + 3);
  assert.match(
    body,
    /if \(windowState\.quitting \|\| !windowState\.tray \|\| process\.platform !== "darwin"\) return;/,
  );
  assert.match(body, /window\.hide\(\)/);

  const windowControl = mainSource.slice(
    mainSource.indexOf(
      'case "minimize":',
      mainSource.indexOf("IPC.invoke.windowControl"),
    ),
  );
  assert.match(
    windowControl.slice(0, windowControl.indexOf('case "toggleMaximize":')),
    /mainWindow\.minimize\(\)/,
  );
});

test("a stored quit preference still quits while the tray is resident", () => {
  // `window-all-closed` used to skip `app.quit()` whenever a tray existed.
  // With D216's always-present tray that meant a "quit" user could never
  // exit, so the guard now reads the user's choice instead of the tray.
  const handler = shutdownSource.slice(
    shutdownSource.indexOf('app.on("window-all-closed"'),
  );
  const body = handler.slice(0, handler.indexOf("});") + 3);
  assert.doesNotMatch(body, /!tray/);
  assert.match(body, /state\.closeBehavior === "tray" && state\.tray/);
  assert.match(body, /app\.quit\(\)/);

  // The close path itself quits directly rather than relying on that handler.
  assert.match(
    mainSource,
    /windowsAllowedToClose\.add\(window\);\s*\n\s*app\.quit\(\);/,
  );
});

test("permission to close does not leak into the next window", () => {
  // A module-level latch stayed true after the window it was set for closed,
  // so the window `ensureWindow()` created next skipped the prompt entirely.
  assert.doesNotMatch(mainSource, /let allowWindowClose\b/);
  assert.match(
    mainSource,
    /(?:const|readonly)\s+windowsAllowedToClose = new WeakSet<BrowserWindow>\(\)/,
  );
  assert.match(mainSource, /windowsAllowedToClose\.has\(window\)/);
});

test("the stored close behavior is loaded before the first window", () => {
  const ready = mainSource.slice(mainSource.indexOf("app.whenReady()"));
  const readIndex = ready.indexOf("readCloseBehavior(dataDir)");
  const windowIndex = ready.indexOf("await ensureWindow()");
  assert.ok(readIndex > -1 && windowIndex > -1);
  assert.ok(
    readIndex < windowIndex,
    "close behavior must be read before a window can observe it",
  );
});

test("close behavior is not settable on macOS", () => {
  const setter = mainSource.slice(
    mainSource.indexOf("IPC.invoke.closeBehaviorSet"),
  );
  const body = setter.slice(0, setter.indexOf("\n  });") + 6);
  assert.match(body, /process\.platform === "darwin"/);
  assert.match(body, /ErrorCodes\.INVALID_ARGUMENT/);
  assert.match(body, /behavior !== "tray" && behavior !== "quit"/);
});

test("explicit quit asks for confirmation except probes and update restarts", () => {
  assert.match(closeBehaviorSource, /const confirmQuitDialog = async/);
  assert.match(closeBehaviorSource, /labels\.tray\.confirmQuitTitle/);
  const quitHandler = shutdownSource.slice(
    shutdownSource.indexOf('app.on("before-quit"'),
  );
  const body = quitHandler.slice(0, quitHandler.indexOf("shutdownPromise ="));
  assert.match(body, /PI_DESKTOP_BOOT_PROBE/);
  assert.match(
    body,
    /!state\.quitConfirmed && !isAutomatedMode && !isUpdateRestart/,
    "automated probes and update restarts are the only confirmation exemptions",
  );
  assert.match(
    body,
    /const isUpdateRestart = updater\.isInstallingUpdate\(\)/,
    "the updater is asked whether this quit is an update restart",
  );
  // The installer for an in-app update is spawned before app.quit(); a dialog
  // in front of that quit makes the installer time out and the update fail.
  assert.ok(
    body.indexOf("isUpdateRestart") < body.indexOf("confirmQuitDialog()"),
    "the update-restart exemption must gate the dialog, not follow it",
  );
  assert.match(body, /confirmQuitDialog\(\)/);
  // Window-close Quit already chose to exit in the close-behavior dialog.
  assert.match(
    windowSource,
    /already chose to quit in the close-behavior dialog[\s\S]*?windowState\.quitConfirmed = true/,
  );
});

test("macOS tray keeps the native status item instead of mouse-enter tracking", async () => {
  const lifecycle = await readMainModule("bootstrap/app-lifecycle.ts");
  const create = lifecycle.slice(lifecycle.indexOf("function createTray()"));
  const body = create.slice(0, create.indexOf("function resetMenuRendererReady"));
  assert.match(
    body,
    /if \(process\.platform !== "darwin"\) \{[\s\S]*on\("mouse-enter"[\s\S]*on\("right-click"/,
  );
  assert.equal((body.match(/on\("mouse-enter"/g) || []).length, 1);
});

test("Windows sizes the tray icon to the primary display's physical DPI", async () => {
  // issue #2784: a fixed 16px bitmap let the shell stretch the tray icon at
  // high display scaling (200% reads as blur). The source must be resized to
  // 16 * scaleFactor physical pixels on Windows; macOS/Linux keep the fixed
  // logical sizes.
  const lifecycle = await readMainModule("bootstrap/app-lifecycle.ts");
  assert.match(lifecycle, /function trayIconSize\(\)/);
  assert.match(lifecycle, /screen\.getPrimaryDisplay\(\)\.scaleFactor/);
  assert.match(lifecycle, /Math\.max\(16, Math\.round\(16 \* factor\)\)/);
  assert.match(lifecycle, /if \(process\.platform !== "win32"\) return \{ width: 16, height: 16 \};/);
  const create = lifecycle.slice(lifecycle.indexOf("function createTray()"));
  const body = create.slice(0, create.indexOf("function resetMenuRendererReady"));
  assert.match(body, /const size = trayIconSize\(\);/);
  assert.match(body, /source\.resize\(size\)/);
  assert.doesNotMatch(body, /resize\(\{\s*width: process\.platform/);
});

test("Windows tray icon refreshes when the display scale changes at runtime", async () => {
  // issue #2784 follow-up: the icon is built at startup scale, and the shell
  // keeps stretching it after a runtime 100% → 200% change unless the bitmap
  // is rebuilt and swapped via setImage. The size check must skip no-op
  // topology events.
  const lifecycle = await readMainModule("bootstrap/app-lifecycle.ts");
  assert.match(lifecycle, /function refreshTrayIconOnDpiChange\(\)/);
  const refresh = lifecycle.slice(
    lifecycle.indexOf("function refreshTrayIconOnDpiChange()"),
    lifecycle.indexOf("function createTray()"),
  );
  assert.match(refresh, /if \(!state\.tray \|\| size\.width === trayIconSizePx\) return;/);
  assert.match(refresh, /state\.tray\.setImage\(source\.resize\(size\)\)/);
  assert.match(refresh, /trayIconSizePx = size\.width;/);
  const create = lifecycle.slice(lifecycle.indexOf("function createTray()"));
  const body = create.slice(0, create.indexOf("function resetMenuRendererReady"));
  assert.match(body, /trayIconSizePx = size\.width;/);
  assert.match(
    body,
    /if \(process\.platform === "win32"\) \{[\s\S]*screen\.on\("display-metrics-changed", refreshTrayIconOnDpiChange\)[\s\S]*screen\.on\("display-added", refreshTrayIconOnDpiChange\)[\s\S]*screen\.on\("display-removed", refreshTrayIconOnDpiChange\)/,
  );
});

test("lifecycle dialog responses stay bound to the ready main renderer", async () => {
  const brokerSource = await readMainModule("bootstrap/lifecycle-dialog.ts");
  const windowIpcSource = await readMainModule("ipc/window-ipc.ts");
  assert.match(brokerSource, /LIFECYCLE_DIALOG_TIMEOUT_MS = 10_000/);
  assert.match(brokerSource, /request\.windowId !== senderWindowId/);
  assert.match(brokerSource, /request\.dismiss\(request\.requestId\)/);
  assert.match(
    windowIpcSource,
    /IPC\.invoke\.lifecycleDialogRespond[\s\S]*?registrar\.assertMainWindowSender\(event\)[\s\S]*?respondLifecycleDialog\(event\.sender\.id, value\.requestId/,
  );
});
