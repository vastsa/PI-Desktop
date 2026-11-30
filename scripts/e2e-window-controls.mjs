#!/usr/bin/env node
/** Window controls must remain hit-testable through the real work-panel flow.
 * Uses a throwaway profile, production preload/IPC and the built application.
 * Platform CSS emulation is explicitly not native macOS/Linux qualification.
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { parseArgs, promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { mkdtemp, rm, writeFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { catalogs } from "../packages/i18n/dist/index.js";
import { assertDesktopBuild, repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const root = repositoryRoot();
const { values: options } = parseArgs({
  options: {
    "native-edge-drag": { type: "boolean" },
    "backdrop-scale": { type: "string" },
  },
});
const runNativeEdgeDrag = options["native-edge-drag"];
const backdropScale = options["backdrop-scale"];
if (backdropScale !== undefined) {
  assert.ok(["1", "1.75"].includes(backdropScale), "--backdrop-scale must be 1 or 1.75");
  assert.ok(!runNativeEdgeDrag, "native edge drags require the full window-control flow");
}
const defaultWindowCornerRadius = backdropScale === undefined ? await readDefaultCornerRadius() : undefined;
const execFileAsync = promisify(execFile);
const { appDir } = assertDesktopBuild(root);
const { electronBinary } = resolveElectronBinary(root);
const binary = resolveHostBinary();
const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "pi-window-controls-"));
const isolatedEnv = {
  HOME: join(temp, "home"), USERPROFILE: join(temp, "home"),
  XDG_CONFIG_HOME: join(temp, "home/.config"),
  PI_CODING_AGENT_DIR: join(temp, "home/.pi/agent"),
  PI_DESKTOP_AGENTS_DIR: join(temp, "home/agents"),
};
await mkdir(isolatedEnv.HOME, { recursive: true });
const port = Number(process.env.PI_DESKTOP_CHROME_CDP_PORT || 9347);
const pending = new Map();
let sequence = 0;
let socket;
let child;
let output = "";
let failed = false;

async function readDefaultCornerRadius() {
  const tokens = await readFile(join(root, "apps/desktop/src/styles/tokens.css"), "utf8");
  const mediumRadius = tokens.match(/^\s*--radius-md:\s*(\d+(?:\.\d+)?)px;/m);
  assert.ok(mediumRadius, "the global medium radius token is defined");
  return Number(mediumRadius[1]);
}

async function waitFor(predicate, label) {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    if (await predicate()) return;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}`);
}
function send(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`CDP timeout: ${method}`));
    }, 15_000);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}
async function settle() {
  await evaluate(`(async () => {
    await new Promise(requestAnimationFrame);
    await Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity)
      .map(a => a.finished.catch(() => {})));
    await new Promise(requestAnimationFrame);
  })()`);
}
async function click(selector, waitForPaint = true) {
  const point = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) throw new Error('Missing target: ' + ${JSON.stringify(selector)});
    const r = el.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    if (!el.contains(document.elementFromPoint(x, y))) throw new Error('Obscured target: ' + ${JSON.stringify(selector)} + ' by ' + document.elementFromPoint(x, y)?.className);
    return { x, y };
  })()`);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  }
  if (waitForPaint) await settle();
}
async function checkControls(label) {
  const result = await evaluate(`(() => {
    const buttons = [...document.querySelectorAll('.window-control-btn')];
    const band = document.querySelector('.window-controls');
    const header = document.querySelector('.work-panel-header');
    if (band && header && getComputedStyle(band).backgroundColor !== getComputedStyle(header).backgroundColor)
      throw new Error('Window-control background differs from the adjacent panel header');
    return buttons.map(el => {
      const r = el.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      return { label: el.getAttribute('aria-label'), visible: r.width > 0 && r.height > 0 &&
        x >= 0 && x < innerWidth && y >= 0 && y < innerHeight,
        reachable: el.contains(document.elementFromPoint(x, y)) };
    });
  })()`);
  const ok = process.platform === "darwin"
    ? result.length === 0
    : result.length === 3 && result.every(r => r.visible && r.reachable);
  console.log(`${ok ? "PASS" : "FAIL"} ${label}: ${JSON.stringify(result)}`);
  if ((!ok || label === "panel opened") && process.env.PI_DESKTOP_CHROME_ARTIFACT_DIR) {
    const dir = resolve(process.env.PI_DESKTOP_CHROME_ARTIFACT_DIR);
    await mkdir(dir, { recursive: true });
    const shot = await send("Page.captureScreenshot");
    await writeFile(join(dir, ok ? "window-controls-fixed.png" : "window-controls-failure.png"), Buffer.from(shot.data, "base64"));
  }
  assert.ok(ok, label);
}

async function checkConversationTogglePaint() {
  const selector = JSON.stringify('.session-pane[data-visible="true"] .thread-content');
  await waitFor(() => evaluate(`document.querySelector(${selector})?.textContent.includes('A row of the scrolling conversation.')`),
    "fixture conversation rendered");
  const { x, width, y, below } = await evaluate(`(() => {
    const content = document.querySelector(${selector});
    const scroll = content.closest('.thread-scroll');
    scroll.scrollTop = Math.floor(scroll.scrollHeight / 2);
    const toggle = document.querySelector('.app-work-panel-toggle').getBoundingClientRect();
    const bar = document.querySelector('.conversation-topbar').getBoundingClientRect();
    const x = Math.ceil(toggle.left), right = Math.floor(toggle.right + 6);
    const below = Math.ceil(bar.bottom) + 4;
    const row = content.getBoundingClientRect();
    if (!scroll.scrollTop || row.left > x || row.right < right || row.top > toggle.top || row.bottom < below + 2)
      throw new Error('The scrolled transcript must reach behind the toggle and its trailing gap');
    return { x, width: right - x, y: Math.floor(toggle.top + toggle.height / 2), below };
  })()`);
  const strip = async top => (await send("Page.captureScreenshot", {
    format: "png", clip: { x, y: top, width, height: 2, scale: 1 },
  })).data;
  // Contrast the same two strips so a transparent gap cannot pass on a plain transcript.
  const shots = [];
  try {
    for (const color of ["magenta", "lime"]) {
      await evaluate(`document.querySelector(${selector}).style.backgroundColor = ${JSON.stringify(color)}`);
      shots.push({ band: await strip(y), transcript: await strip(below) });
    }
    assert.notEqual(shots[0].transcript, shots[1].transcript, "the visible transcript must change below the titlebar");
    console.log("PASS visible transcript changes below the titlebar");
    assert.ok(shots[0].band === shots[1].band, "the transcript must not show through the toggle or its trailing gap");
  } finally {
    await evaluate(`document.querySelector(${selector}).style.removeProperty('background-color')`);
  }
  console.log("PASS scrolling content stays behind the work-panel toggle and its trailing gap");
}

// Runs in the renderer, both during the panel animations and after it unmounts.
function measureConversationActions(requiredLabels) {
  const actions = document.querySelector(".ct-actions");
  const toggle = document.querySelector(".app-work-panel-toggle");
  const buttons = [...actions.querySelectorAll(".ct-icon-btn")];
  const present = requiredLabels.every(label => buttons.some(button => button.getAttribute("aria-label") === label));
  const reachable = present && buttons.every(button => {
    const rect = button.getBoundingClientRect();
    const y = rect.top + rect.height / 2;
    return !button.disabled && rect.width > 2 && rect.height > 0 && [rect.left + 1, rect.right - 1].every(x =>
      button.contains(document.elementFromPoint(x, y)));
  });
  return { gap: toggle.getBoundingClientRect().left - actions.getBoundingClientRect().right, reachable };
}

function assertConversationActions(frames, label) {
  assert.ok(frames.length > 0, `no hit-test samples for ${label}`);
  // Two DOMRect coordinates can round independently at fractional display scaling.
  const failures = frames.filter(frame => !(frame.gap >= 8 - 0.0001 && frame.reachable));
  assert.equal(failures.length, 0, `${label}: ${JSON.stringify(failures)}`);
}

function waitForPanelState(open) {
  return waitFor(() => evaluate(`document.querySelector('.app-work-panel-toggle')?.getAttribute('aria-pressed') === '${open}' &&
    !!document.querySelector('.work-panel') === ${open}`), open ? "work panel open" : "work panel closed");
}

async function checkWorkPanelToggleBackdrop() {
  const [platform, locale, dpr] = await evaluate(
    "[document.documentElement.dataset.platform, document.documentElement.lang, window.devicePixelRatio]",
  );
  if (backdropScale !== undefined) {
    assert.equal(dpr, Number(backdropScale), "Electron display scale");
  }
  const { newTask, search } = catalogs[locale].nav;
  const measure = `(${measureConversationActions})(${JSON.stringify([newTask, search])})`;
  await send("Emulation.setDeviceMetricsOverride", {
    width: 807, height: 567, deviceScaleFactor: dpr, mobile: false,
  });
  await send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
  });
  await evaluate(`document.documentElement.dataset.platform = "win32";
    window.__PI_TOPBAR_FRAMES__ = {};
    document.addEventListener("animationstart", function samplePanel(event) {
      if (!["work-panel-in", "work-panel-out"].includes(event.animationName)) return;
      const panel = event.target;
      if (!panel.matches(".work-panel")) return;
      const animation = panel.getAnimations().find(a => a.animationName === event.animationName);
      const { duration } = animation.effect.getComputedTiming();
      const originalTime = animation.currentTime;
      const frames = [];
      for (let step = 0; step <= 20; step++) {
        animation.currentTime = duration * step / 20;
        frames.push({ step, ...${measure} });
      }
      animation.currentTime = originalTime;
      window.__PI_TOPBAR_FRAMES__[event.animationName] = frames;
      if (event.animationName === "work-panel-out") {
        document.removeEventListener("animationstart", samplePanel);
      }
    });`);
  try {
    await settle();
    assert.deepEqual(await evaluate("[innerWidth, innerHeight, devicePixelRatio]"), [807, 567, dpr], "narrow viewport and DPR");
    console.log(`INFO 807×567 win32 CSS at DPR ${dpr} on ${process.platform}`);
    await waitForPanelState(false);
    for (const direction of ["in", "out"]) {
      const name = JSON.stringify(`work-panel-${direction}`);
      await click(".app-work-panel-toggle", false);
      await waitFor(() => evaluate(`!!window.__PI_TOPBAR_FRAMES__[${name}]`), `sample ${name}`);
      const frames = await evaluate(`window.__PI_TOPBAR_FRAMES__[${name}]`);
      assertConversationActions(frames, `807×567 win32 ${name}`);
      await settle();
      await waitForPanelState(direction === "in");
    }
    assertConversationActions([await evaluate(measure)], "settled closed panel");
    console.log("PASS New Task and Search stay reachable through open, close and settled closed states");
    // Let the hover fade finish before comparing two screenshots of the transparent toggle.
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 500 });
    await settle();
    await checkConversationTogglePaint();
  } finally {
    await send("Emulation.clearDeviceMetricsOverride");
    await send("Emulation.setEmulatedMedia", { features: [] });
    await evaluate(`document.documentElement.dataset.platform = ${JSON.stringify(platform)};`);
  }
}

async function checkWindowsRoundedCorners(
  label,
  rounded = true,
  radius = rounded ? defaultWindowCornerRadius : 0,
) {
  if (process.platform !== "win32") return;
  let corners;
  let probeError;
  await evaluate(`window.piDesktop.invoke('pi-desktop/menu/nativeAction', { action: 'restoreMainWindow' })`);
  await waitFor(() => evaluate(`document.hasFocus()`), `${label} window focused`);
  try {
    await waitFor(async () => {
      try {
        const { stdout } = await execFileAsync("pwsh.exe", [
          "-NoLogo", "-NoProfile", "-File",
          fileURLToPath(new URL("./e2e/probe-window-corners.ps1", import.meta.url)),
          String(child.pid), String(radius),
        ]);
        corners = JSON.parse(stdout.trim());
        probeError = undefined;
        if (corners.windowsBuild >= 22000) {
          return corners.cornerMode === "dwm-native" &&
            corners.innerCornerOwned === true && corners.thickFrameStyle === true &&
            corners.nativeHitSampleCount > 0;
        }
        return corners.topLeftCutout === rounded && corners.topRightCutout === rounded &&
          corners.bottomLeftCutout === rounded && corners.bottomRightCutout === rounded &&
          corners.innerCornerOwned === true && corners.gridMismatches === 0 &&
          corners.insideSamples > 0 && (!rounded || corners.outsideSamples > 0);
      } catch (error) {
        probeError = String(error);
        return false;
      }
    }, label);
  } catch (error) {
    throw new Error(`${label}: ${JSON.stringify(corners)}; ${probeError ?? String(error)}`);
  }
  if (corners.windowsBuild < 22000) {
    assert.deepEqual([
      corners.topLeftCutout,
      corners.topRightCutout,
      corners.bottomLeftCutout,
      corners.bottomRightCutout,
    ], [rounded, rounded, rounded, rounded], label);
  }
  assert.equal(corners.innerCornerOwned, true, label);
  assert.equal(corners.thickFrameStyle, true, label);
  if (corners.windowsBuild < 22000) {
    assert.equal(corners.gridMismatches, 0, `${label}: native corner hit grid`);
  }
  assert.ok(corners.insideSamples > 0, `${label}: inside hit samples`);
  if (rounded && corners.windowsBuild < 22000) {
    assert.ok(corners.outsideSamples > 0, `${label}: outside click-through samples`);
  }
  if (corners.windowsBuild >= 22000) {
    console.log(`INFO ${label}: native DWM corner hit behavior recorded: ${JSON.stringify(corners.nativeCornerHitBehavior)}`);
  }
  console.log(`PASS ${label}: ${JSON.stringify(corners)}`);
}

async function checkNativeWindowResizes(edges) {
  if (process.platform !== "win32") return;
  if (!runNativeEdgeDrag) {
    console.log("SKIP native edge drag: run with --native-edge-drag on an interactive Windows desktop");
    return;
  }
  for (const edge of edges) {
    await evaluate(`window.piDesktop.invoke('pi-desktop/menu/nativeAction', { action: 'restoreMainWindow' })`);
    await waitFor(() => evaluate(`document.hasFocus()`), `${edge} drag window focused`);
    const { stdout } = await execFileAsync("pwsh.exe", [
      "-NoLogo", "-NoProfile", "-File",
      fileURLToPath(new URL("./e2e/drag-window-edge.ps1", import.meta.url)),
      String(child.pid), edge,
    ]);
    const bounds = JSON.parse(stdout.trim());
    assert.equal(bounds.restored, true, `restore after ${edge} drag: ${stdout}`);
    if (edge === "right") {
      assert.ok(Math.abs(bounds.afterWidth - bounds.beforeWidth) >= 20, `right edge: ${stdout}`);
      assert.equal(bounds.afterX, bounds.beforeX);
      assert.equal(bounds.afterHeight, bounds.beforeHeight);
    } else if (edge === "left") {
      assert.ok(Math.abs(bounds.afterWidth - bounds.beforeWidth) >= 20, `left edge: ${stdout}`);
      assert.ok(Math.abs(bounds.afterX + bounds.afterWidth - bounds.beforeX - bounds.beforeWidth) <= 2, `left anchor: ${stdout}`);
      assert.equal(bounds.afterHeight, bounds.beforeHeight);
    } else if (edge === "bottom") {
      assert.ok(Math.abs(bounds.afterHeight - bounds.beforeHeight) >= 20, `bottom edge: ${stdout}`);
      assert.equal(bounds.afterY, bounds.beforeY);
      assert.equal(bounds.afterWidth, bounds.beforeWidth);
    } else if (edge === "bottom-left") {
      // Win32 can reposition a synthetic cursor during a native corner drag.
      // Both axes must move while the opposite edges remain anchored.
      assert.ok(Math.abs(bounds.afterWidth - bounds.beforeWidth) >= 8, `corner width: ${stdout}`);
      assert.ok(Math.abs(bounds.afterHeight - bounds.beforeHeight) >= 8, `corner height: ${stdout}`);
      assert.ok(Math.abs(bounds.afterX + bounds.afterWidth - bounds.beforeX - bounds.beforeWidth) <= 2, `corner right anchor: ${stdout}`);
      assert.equal(bounds.afterY, bounds.beforeY);
    } else if (edge === "left-min") {
      assert.ok(bounds.afterWidth >= 800 && bounds.afterWidth <= 810, `minimum width: ${stdout}`);
    } else {
      assert.ok(bounds.afterHeight >= 560 && bounds.afterHeight <= 570, `minimum height: ${stdout}`);
    }
    console.log(`PASS native ${edge} drag: ${stdout.trim()}`);
  }
  await checkWindowsRoundedCorners("resized window corner behavior remains correct");
}

async function createRadiusPlugin() {
  const radiusPluginPath = join(temp, "window-radius-plugin");
  await mkdir(radiusPluginPath, { recursive: true });
  await writeFile(join(radiusPluginPath, "manifest.json"), JSON.stringify({
    schemaVersion: 1,
    id: "demo.window-radius",
    name: "Window radius E2E",
    version: "0.1.0",
    main: "main.js",
    permissions: ["ui.theme", "ui.window.appearance"],
    contributes: {
      themes: [{ id: "square", label: "Square window", base: "dark", path: "theme.css" }],
      windowAppearance: { cornerRadius: 0 },
    },
  }));
  await writeFile(join(radiusPluginPath, "main.js"), "// E2E theme fixture.\n");
  await writeFile(join(radiusPluginPath, "theme.css"), ":root[data-theme=\"dark\"] { --ds-bg-primary: #181818; }\n");
  return radiusPluginPath;
}

async function run() {
  const host = new Host(binary, join(temp, "data"), { env: isolatedEnv });
  let sessionId;
  try {
    await host.start();
    await host.call("workspace.set", { path: temp });
    const { session } = await host.call("session.create", { title: "Window controls regression" });
    sessionId = session.id;
    await host.call("session.appendMessage", { sessionId, message: {
      id: "window-controls-transcript", role: "assistant", status: "complete",
      createdAt: new Date().toISOString(), content: "A row of the scrolling conversation.\n\n".repeat(60),
    } });
  } finally {
    await host.stop();
  }
  const env = { ...process.env, ...isolatedEnv, PI_DESKTOP_DATA_DIR: join(temp, "data"),
    PI_DESKTOP_HOST_BIN: binary, PI_DESKTOP_START_MAXIMIZED: "0",
    PI_DESKTOP_MCP_CONTROL: "0", ELECTRON_RENDERER_URL: "" };
  delete env.ELECTRON_RUN_AS_NODE;
  const electronArgs = [`--remote-debugging-port=${port}`, `--user-data-dir=${join(temp, "profile")}`];
  if (backdropScale !== undefined) electronArgs.push(`--force-device-scale-factor=${backdropScale}`);
  child = spawn(electronBinary, [...electronArgs, "."],
    { cwd: appDir, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", data => { output = (output + data).slice(-4000); });
  child.stderr.on("data", data => { output = (output + data).slice(-4000); });
  let target;
  await waitFor(async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) });
      target = (await response.json()).find(t => t.type === "page" && t.url.includes("out/renderer/index.html") && !t.url.includes("surface="));
      return !!target;
    } catch { return false; }
  }, "renderer target");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    const entry = pending.get(message.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  };
  await waitFor(() => evaluate(`!!document.querySelector('.main-pane') && !document.querySelector('.startup-splash')`), "ready shell");
  await evaluate("window.__PI_DESKTOP__.skipStartupOverlays()");
  const restored = await evaluate(`window.piDesktop.invoke('pi-desktop/menu/nativeAction', {action:'restoreMainWindow'})`);
  assert.equal(restored.ok, true, "restore the fixture window");
  await waitFor(() => evaluate(`document.visibilityState === 'visible'`), "visible fixture window");
  await evaluate(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(sessionId)})`);
  await waitFor(() => evaluate(`document.querySelector('.app-work-panel-toggle')?.disabled === false`), "active session");
  await settle();
  if (backdropScale !== undefined) return checkWorkPanelToggleBackdrop();
  await checkControls("panel closed");
  await checkWorkPanelToggleBackdrop();
  await checkWindowsRoundedCorners("normal window corner behavior");
  await checkNativeWindowResizes(["left-min", "bottom-min"]);
  await click(".app-work-panel-toggle");
  await waitFor(() => evaluate(`!!document.querySelector('.work-panel')`), "panel opened");
  await settle();
  await checkControls("panel opened");
  await checkNativeWindowResizes(["right", "left", "bottom", "bottom-left"]);
  if (process.platform !== "darwin") {
    for (const platform of ["win32", "linux"]) {
      for (const theme of ["light", "dark"]) {
        await evaluate(`document.documentElement.dataset.platform = ${JSON.stringify(platform)};
          window.__PI_DESKTOP__.setThemeAttr(${JSON.stringify(theme)})`);
        await settle();
        await checkControls(`${platform}/${theme} CSS with panel open (emulated)`);
      }
    }
    await evaluate(`document.documentElement.dataset.platform = ${JSON.stringify(process.platform)}`);
  }
  await click('[data-nav="toggle-sidebar"]');
  await checkControls("sidebar toggled with panel open");
  await waitFor(() => evaluate(`!!document.querySelector('.work-panel-maximize')`), "work-panel maximize action");
  await click(".work-panel-maximize");
  await waitFor(() => evaluate(`!!document.querySelector('.work-panel-maximized')`), "panel maximized");
  await checkControls("panel maximized");
  await click('[data-nav="toggle-sidebar"]');
  await checkControls("sidebar toggled with panel maximized");
  await click(".work-panel-maximize");
  await checkControls("panel restored");
  await evaluate(`window.piDesktop.invoke('pi-desktop/menu/nativeAction', {action:'toggleFullScreen'})`);
  await waitFor(() => evaluate(`window.piDesktop.invoke('pi-desktop/menu/nativeAction', {action:'restoreMainWindow'}).then(s => s.ok && s.data.fullScreen)`), "native fullscreen");
  await settle();
  await checkControls("native fullscreen with panel open");
  if (process.platform === "win32") {
    const { stdout } = await execFileAsync("pwsh.exe", [
      "-NoLogo", "-NoProfile", "-File",
      fileURLToPath(new URL("./e2e/probe-fullscreen-taskbar.ps1", import.meta.url)),
      String(child.pid),
    ]);
    assert.equal(JSON.parse(stdout.trim()).appCoversTaskbar, true, `fullscreen covers the taskbar: ${stdout.trim()}`);
    console.log("PASS fullscreen covers the taskbar");
  }
  await evaluate(`(() => {
    window.__PI_WINDOW_E2E_LEFT_FULLSCREEN__ = false;
    const off = window.piDesktop.on('pi-desktop/window/event/fullscreen', payload => {
      if (payload.fullScreen !== false) return;
      window.__PI_WINDOW_E2E_LEFT_FULLSCREEN__ = true;
      off();
    });
  })()`);
  await evaluate(`window.piDesktop.invoke('pi-desktop/menu/nativeAction', {action:'toggleFullScreen'})`);
  await waitFor(() => evaluate(`window.__PI_WINDOW_E2E_LEFT_FULLSCREEN__ === true`), "native leave-full-screen event");
  await waitFor(() => evaluate(`document.documentElement.dataset.fullscreen === 'false'`), "shell leaves native fullscreen");
  await settle();
  if (process.platform !== "darwin") {
    await click(".window-control-btn:nth-child(2)");
    await waitFor(() => evaluate(`window.piDesktop.invoke('pi-desktop/window/control', {action:'getState'}).then(s => s.ok && s.data.maximized)`), "native window maximized");
    await checkControls("native window maximized with panel open");
    await click(".window-control-btn:nth-child(2)");
    await waitFor(() => evaluate(`window.piDesktop.invoke('pi-desktop/window/control', {action:'getState'}).then(s => s.ok && !s.data.maximized)`), "native window restored");
  } else {
    await evaluate(`window.piDesktop.invoke('pi-desktop/window/control', {action:'toggleMaximize'})`);
    await waitFor(() => evaluate(`window.piDesktop.invoke('pi-desktop/window/control', {action:'getState'}).then(s => s.ok && s.data.maximized && document.documentElement.dataset.fullscreen === 'false')`), "macOS window zoomed outside fullscreen");
    await settle();
    const draggable = await evaluate(`(() => {
      for (let y = 8; y < 46; y += 8) for (let x = 180; x < innerWidth - 40; x += 32) {
        const el = document.elementFromPoint(x, y);
        if (el && getComputedStyle(el).getPropertyValue('app-region') === 'drag') return true;
      }
      return false;
    })()`);
    assert.ok(draggable, "the zoomed titlebar exposes a native drag region");
    assert.equal(await evaluate(`getComputedStyle(document.querySelector('.app-work-panel-toggle')).getPropertyValue('app-region')`), "no-drag");
    await evaluate(`window.piDesktop.invoke('pi-desktop/window/control', {action:'toggleMaximize'})`);
    await waitFor(() => evaluate(`window.piDesktop.invoke('pi-desktop/window/control', {action:'getState'}).then(s => s.ok && !s.data.maximized)`), "macOS window restored");
    console.log("PASS macOS zoom preserves native caption and button regions");
  }
  await click(".app-work-panel-toggle");
  await waitFor(() => evaluate(`!document.querySelector('.work-panel')`), "panel closed again");
  await checkControls("panel closed again");
  await evaluate(`window.__PI_DESKTOP__.setPage('settings')`);
  await waitFor(() => evaluate(`!!document.querySelector('[data-surface="settings-dialog"]')`), "settings opened");
  await settle();
  await checkControls("settings dialog");
  await click('[data-nav="close-settings"]');
  await waitFor(() => evaluate(`!document.querySelector('[data-surface="settings-dialog"]')`), "settings closed");
  await click(".app-work-panel-toggle");
  await settle();
  await checkControls("panel reopened after settings");
  if (process.platform === "win32") {
    const scheme = await evaluate(`document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'`);
    const setRadius = (radius) => evaluate(`window.piDesktop.invoke(
      'pi-desktop/window/setBackgroundColor',
      { theme: ${JSON.stringify(scheme)}, cornerRadius: ${radius} }
    )`);
    assert.equal((await setRadius(0)).ok, true);
    await checkWindowsRoundedCorners("theme can request square corners", false);
    assert.equal((await setRadius(25)).ok, false, "out-of-range radius is rejected");
    await checkWindowsRoundedCorners("invalid radius leaves the current shape", false);
    assert.equal((await setRadius(defaultWindowCornerRadius)).ok, true);
    await checkWindowsRoundedCorners("theme switch restores the global radius token");
    assert.equal((await setRadius(24)).ok, true);
    await checkWindowsRoundedCorners("authorized theme can request a 24 DIP rounded preference", true, 24);
    assert.equal((await setRadius(defaultWindowCornerRadius)).ok, true);
    await checkWindowsRoundedCorners("returning to the default radius restores the 12 DIP request");
    const radiusPluginPath = await createRadiusPlugin();
    const loaded = await evaluate(`window.piDesktop.invoke(
      'pi-desktop/plugin/loadDevConfirm',
      { path: ${JSON.stringify(radiusPluginPath)}, grantedPermissions: ['ui.theme', 'ui.window.appearance'] }
    )`);
    assert.equal(loaded.ok, true, "authorized theme fixture loads");
    await waitFor(() => evaluate(`window.piDesktop.invoke('pi-desktop/plugin/themes').then(
      result => result.ok && result.data.some(theme => theme.id === 'plugin:demo.window-radius:square' && theme.windowCornerRadius === 0)
    )`), "theme catalog includes the authorized radius");
    const chooseTheme = (themeId) => evaluate(`(async () => {
      const current = await window.piDesktop.invoke('pi-desktop/settings/get');
      if (!current.ok) return current;
      return window.piDesktop.invoke('pi-desktop/settings/set', { ...current.data, theme: ${JSON.stringify(themeId)} });
    })()`);
    const reloadTheme = async (themeId, label) => {
      assert.equal((await chooseTheme(themeId)).ok, true, label);
      await send("Page.reload");
      await waitFor(async () => {
        try {
          return await evaluate(`!!document.querySelector('.main-pane') && !document.querySelector('.startup-splash') &&
            document.documentElement.dataset.pluginTheme === ${JSON.stringify(themeId.startsWith("plugin:") ? themeId : undefined)}`);
        } catch { return false; }
      }, label);
    };
    await reloadTheme("plugin:demo.window-radius:square", "selected plugin theme");
    await checkWindowsRoundedCorners("selected plugin theme makes square corners", false);
    await reloadTheme("dark", "returned to built-in theme");
    await checkWindowsRoundedCorners("built-in theme restores rounded corners");
  }
  if (process.platform !== "darwin") {
    await click(".window-control-btn:first-child", false);
    await waitFor(() => evaluate(`document.visibilityState === 'hidden'`), "native minimize");
    await evaluate(`window.piDesktop.invoke('pi-desktop/menu/nativeAction', {action:'toggleMainWindow'})`);
    await waitFor(() => evaluate(`document.visibilityState === 'visible'`), "native window shown");
    await settle();
    await checkControls("restored after native minimize");
    await checkWindowsRoundedCorners("corner behavior after native minimize and restore");
    // Configure only the disposable profile so close-to-tray can be observed
    // without leaving a blocking native confirmation dialog on the test runner.
    await evaluate(`window.piDesktop.invoke('pi-desktop/window/closeBehavior/set', {behavior:'tray'})`);
    await click(".window-control-close", false);
    await waitFor(() => evaluate(`document.visibilityState === 'hidden'`), "native close-to-tray");
    console.log("PASS native minimize and close actions");
  }
  console.log(`PASS native ${process.platform} window-control flow`);
}

try {
  await run();
} catch (error) {
  failed = true;
  console.error(error);
  console.error(output);
} finally {
  socket?.close();
  for (const entry of pending.values()) clearTimeout(entry.timer);
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill();
    await Promise.race([exited, delay(5000)]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
  await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exitCode = failed ? 1 : 0;
