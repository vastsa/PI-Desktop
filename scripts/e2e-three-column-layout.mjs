#!/usr/bin/env node
/**
 * E2E-LAYOUT-three-column-width-priority.
 *
 * Launches the built desktop app with a throwaway profile and drives the
 * renderer over CDP: opens the work panel through the capture rig, drags the
 * inner divider with synthetic pointer events, toggles the sidebar, and asserts
 * the fixed-window three-column contract:
 *
 *   - the native window width never changes (opening, dragging, closing);
 *   - MainChat never measures below its 450px floor, including mid-drag and
 *     while `sidebar-out` still occupies flex space;
 *   - the expanded sidebar yields at the threshold and returns when the panel
 *     closes;
 *   - a manual reopen spends work-panel width first, otherwise targeting 460px;
 *     that width is only borrowed: the stored preferred width is unchanged,
 *     collapsing the sidebar again restores it, and divider drags still stop
 *     at the 244px minimum.
 *
 * Prereqs: `pnpm --filter @pi-desktop/desktop build` (or `pnpm build:js`) and a
 * host-core binary (target/debug, target/release, or PI_DESKTOP_HOST_BIN).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { Host } from "./e2e/host.mjs";
import { checkSidebarProjectMenuPlacement, checkSidebarRowStates } from "./e2e/sidebar-row-states.mjs";
import { checkSidebarSettings } from "./e2e/sidebar-settings.mjs";
import { checkSidebarFold } from "./e2e/sidebar-fold.mjs";
import { checkSidebarResize } from "./e2e/sidebar-resize.mjs";
import { checkSessionAutoArchive } from "./e2e/sidebar-session-archive.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const appDir = join(root, "apps", "desktop");
const electronBin =
  process.platform === "win32"
    ? join(appDir, "node_modules/electron/dist/electron.exe")
    : join(appDir, "node_modules/.bin/electron");
const cdpPort = Number(process.env.PI_DESKTOP_LAYOUT_CDP_PORT || 9336);
const MAIN_PANE_MIN_WIDTH = 450;
const MAIN_PANE_REOPEN_TARGET_WIDTH = 460;
const WORK_PANEL_MIN_WIDTH = 244;

function resolveHostBinary() {
  const candidates = [
    process.env.PI_DESKTOP_HOST_BIN?.trim(),
    join(root, "target", "debug", "pi-desktop-host-core"),
    join(root, "target", "debug", "pi-desktop-host-core.exe"),
    join(root, "target", "release", "pi-desktop-host-core"),
    join(root, "target", "release", "pi-desktop-host-core.exe"),
  ].filter(Boolean);
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(
      `host-core binary not found; run cargo build -p host-core or set PI_DESKTOP_HOST_BIN\nchecked: ${candidates.join(", ")}`,
    );
  }
  return found;
}

/**
 * Seed five retained project groups into the same throwaway data directory the
 * app will open, using only the host protocol:
 *
 *   alpha   five sessions across recent and old reply dates, so the flat group
 *           draws per-row dates as well as sessions
 *   beta    one session, the smallest non-empty group
 *   gamma   no sessions, the empty group
 *   delta   ten sessions that the renderer pins, so the Pinned section has more
 *           rows than its eight-row budget
 *   history twelve unpinned sessions for the project load-more reset flow
 *
 * `session.import` is the only protocol entry point that accepts a session's own
 * timestamps, which supplies the relative and calendar-date row labels. The
 * retained-tab list, the pin set, and the project ordering are renderer-local,
 * so they are handed to the app through its own persisted sidebar preferences.
 *
 * `tempDirs` receives the project root as soon as it exists, so a failure here
 * still leaves the caller's clean-up able to remove it.
 */
async function seedSidebarProjects(hostBinary, dataDir, tempDirs, includeClosedArchive = false) {
  const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-layout-projects-")));
  tempDirs.push(projectRoot);
  const alpha = join(projectRoot, "alpha");
  const beta = join(projectRoot, "beta");
  const gamma = join(projectRoot, "gamma");
  const delta = join(projectRoot, "delta");
  const history = join(projectRoot, "history");
  const closed = join(projectRoot, "closed");
  if (includeClosedArchive) mkdirSync(closed, { recursive: true });
  for (const dir of [alpha, beta, gamma, delta, history]) mkdirSync(dir, { recursive: true });

  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const dayStart = startOfToday.getTime();
  const stamp = (ms) => new Date(ms).toISOString();
  // These offsets are anchored to local midnight so the calendar-day boundary
  // is stable even when this suite runs late in the day.
  const alphaRows = [
    ["alpha today b", Date.now() - 120_000],
    ["alpha today a", Date.now() - 60_000],
    ["alpha yesterday", dayStart - 60_000],
    ["alpha this week", dayStart - 3 * 86400_000],
    ["alpha older", dayStart - 20 * 86400_000],
  ];
  const betaRows = [["beta today", Date.now() - 60_000]];
  // Ten rows, so the Pinned section's eight-row budget has to scroll.
  const deltaRows = Array.from({ length: 10 }, (_, index) => [
    `delta pinned ${index}`,
    Date.now() - 60_000 - index * 1_000,
  ]);
  const alphaSessionIds = [];

  const host = new Host(hostBinary, dataDir);
  try {
    await host.start();
    await host.call("settings.set", { sidebarSessionTime: true, language: "en" });
    await host.call("workspace.set", { path: alpha });
    const importRow = async (id, title, projectPath, updatedMs) => {
      const messages = id === "e2e-fold-alpha-4" ? [{
        id: "old-message", role: "user", content: "Archive probe", createdAt: stamp(updatedMs), status: "complete",
      }] : [];
      const result = await host.call("session.import", {
        session: {
          id,
          title,
          messageCount: messages.length,
          projectPath,
          modelId: null,
          providerId: null,
          mode: "agent",
          thinkingLevel: "medium",
          permissionMode: "inherit",
          createdAt: stamp(updatedMs - 3_600_000),
          updatedAt: stamp(updatedMs),
        },
        messages,
      });
      if (!result?.imported) {
        throw new Error(`session.import skipped ${id}: ${JSON.stringify(result)}`);
      }
    };
    for (const [index, [title, updatedMs]] of alphaRows.entries()) {
      const id = `e2e-fold-alpha-${index}`;
      await importRow(id, title, alpha, updatedMs);
      alphaSessionIds.push(id);
    }
    await importRow("e2e-fold-beta-0", betaRows[0][0], beta, betaRows[0][1]);
    await importRow("e2e-state-standalone", "standalone state probe", null, Date.now());
    if (includeClosedArchive) await importRow("e2e-closed-archived", "closed project archive probe", closed, Date.now());
    const pinnedSessionIds = [];
    for (const [index, [title, updatedMs]] of deltaRows.entries()) {
      const id = `e2e-fold-delta-${index}`;
      await importRow(id, title, delta, updatedMs);
      pinnedSessionIds.push(id);
    }
    const historySessionIds = [];
    for (let index = 0; index < 12; index += 1) {
      const id = `e2e-history-project-${index}`;
      await importRow(id, `history session ${index}`, history, Date.now() - index * 1_000);
      historySessionIds.push(id);
    }

    // The host canonicalizes every project path; read the stored values back so
    // the renderer's retained-tab list matches exactly.
    const listed = await host.call("session.list");
    const rows = listed?.sessions ?? [];
    const canonical = (sessionId) =>
      rows.find((session) => session.id === sessionId)?.projectPath ?? null;
    const paths = {
      alpha: canonical("e2e-fold-alpha-0"),
      beta: canonical("e2e-fold-beta-0"),
      gamma,
      delta: canonical("e2e-fold-delta-0"),
      history: canonical("e2e-history-project-0"),
    };
    if (!paths.alpha || !paths.beta || !paths.delta || !paths.history) {
      throw new Error(`seeded sessions carry no project path: ${JSON.stringify(paths)}`);
    }
    return {
      paths,
      alphaSessionIds,
      pinnedSessionIds,
      historySessionIds,
      keys: [paths.alpha, paths.beta, paths.gamma, paths.delta, paths.history],
    };
  } finally {
    await host.stop();
  }
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.closed = false;
    this.seq = 0;
    this.pending = new Map();
    this.console = [];
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (
        message.method === "Runtime.consoleAPICalled" ||
        message.method === "Runtime.exceptionThrown"
      ) {
        this.console.push(
          `[${message.method}] ${JSON.stringify(message.params).slice(0, 400)}`,
        );
        if (this.console.length > 40) this.console.shift();
        return;
      }
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve(message.result);
    };
    ws.onclose = () => {
      this.closed = true;
      for (const entry of this.pending.values()) {
        entry.reject(new Error("CDP websocket closed"));
      }
      this.pending.clear();
    };
  }

  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.onerror = () => reject(new Error(`CDP websocket failed: ${url}`));
      ws.onopen = () => resolve(new CdpClient(ws));
    });
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error("CDP websocket closed"));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          JSON.stringify(result.exceptionDetails),
      );
    }
    return result.result.value;
  }
}

async function listTargets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(2_000),
  });
  return response.json();
}

async function waitFor(predicate, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(150);
  }
  throw new Error(
    `timeout waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`,
  );
}

const MEASURE = `(() => {
  const round = (element) =>
    element ? Math.round(element.getBoundingClientRect().width) : null;
  const main = document.querySelector(".main-pane");
  const panel = document.querySelector('[data-testid="work-panel"]');
  const sidebar = document.querySelector(".sidebar, .sidebar-rail");
  const chatShell = document.querySelector(".app-chat-shell");
  const handle = document.querySelector(".work-panel-resize");
  return {
    windowWidth: window.innerWidth,
    chatHidden: chatShell?.hidden ?? null,
    settings: Boolean(document.querySelector(".settings-shell")),
    sidebar: round(sidebar),
    sidebarKind: sidebar ? String(sidebar.className).split(" ")[0] : null,
    main: round(main),
    panel: round(panel),
    handle: handle
      ? {
          x: Math.round(handle.getBoundingClientRect().left + handle.getBoundingClientRect().width / 2),
          y: Math.round(handle.getBoundingClientRect().top + handle.getBoundingClientRect().height / 2),
        }
      : null,
  };
})()`;

const results = [];
let activeCdp = null;
function check(ok, label, detail = "") {
  results.push({ ok, label, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
}

async function main() {
  if (!existsSync(join(appDir, "out/main/index.js"))) {
    console.error("desktop app not built. Run: pnpm --filter @pi-desktop/desktop build");
    process.exit(1);
  }
  if (!existsSync(electronBin)) {
    console.error("Electron binary missing:", electronBin);
    process.exit(1);
  }

  const hostBinary = resolveHostBinary();
  const dataDir = mkdtempSync(join(tmpdir(), "pi-layout-data-"));
  const profileDir = mkdtempSync(join(tmpdir(), "pi-layout-profile-"));
  // Every throwaway directory, created before the child exists so a seeding
  // failure cannot leak one.
  const tempDirs = [dataDir, profileDir];
  const removeTempDirs = () => {
    for (const dir of tempDirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  };
  let sidebarSeed = null;
  try {
    const includeClosedArchive = process.argv.includes("--sidebar-archive");
    sidebarSeed = await seedSidebarProjects(hostBinary, dataDir, tempDirs, includeClosedArchive);
    await writeFile(join(dataDir, "sidebar-preferences.json"), JSON.stringify({
      sessionMeta: {
        ...Object.fromEntries(sidebarSeed.pinnedSessionIds.map(id => [id, { pinned: true }])),
        ...(includeClosedArchive ? { "e2e-closed-archived": { archived: true } } : {}),
      },
      projectMeta: Object.fromEntries(sidebarSeed.keys.map((key, order) => [key, { order }])),
      projectSort: "manual",
      sessionView: { sort: "recent", archived: false },
      openProjectPaths: sidebarSeed.keys,
    }));
  } catch (error) {
    removeTempDirs();
    throw error;
  }
  const child = spawn(
    electronBin,
    [`--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profileDir}`, "."],
    {
      cwd: appDir,
      env: {
        ...process.env,
        HOME: profileDir,
        USERPROFILE: profileDir,
        XDG_CONFIG_HOME: join(profileDir, ".config"),
        PI_CODING_AGENT_DIR: join(profileDir, ".pi", "agent"),
        PI_DESKTOP_AGENTS_DIR: join(profileDir, ".agents"),
        PI_DESKTOP_MCP_CONTROL: "0",
        PI_DESKTOP_DATA_DIR: dataDir,
        PI_DESKTOP_HOST_BIN: hostBinary,
        PI_DESKTOP_START_MAXIMIZED: "0",
        ELECTRON_RENDERER_URL: "",
      },
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  const collect = (chunk) => {
    output += String(chunk);
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);

  const cleanup = () => {
    try {
      if (process.platform === "win32" || !child.pid) child.kill("SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    } catch {}
    removeTempDirs();
  };

  const timeout = setTimeout(() => {
    console.error("FAIL three-column layout — timeout after 420s");
    console.error(output.slice(-2_000));
    cleanup();
    process.exit(1);
  }, 420_000);

  try {
    const target = await waitFor(async () => {
      const targets = await listTargets(cdpPort).catch(() => []);
      return targets.find(
        (candidate) =>
          candidate.type === "page" &&
          candidate.webSocketDebuggerUrl &&
          candidate.url.includes("out/renderer/index.html") &&
          !candidate.url.includes("surface="),
      );
    }, "main window CDP target");

    const cdp = await CdpClient.connect(target.webSocketDebuggerUrl);
    activeCdp = cdp;
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true });

    const measure = () => cdp.evaluate(MEASURE);
    const rig = async (expression) => {
      await cdp.evaluate(`window.__PI_CAPTURE__ = 1; ${expression}`);
      await delay(420);
    };
    const clickSidebarToggle = async () => {
      await cdp.evaluate(
        `(() => {
          const toggle =
            document.querySelector(".ct-lead .ct-icon-btn") ??
            document.querySelector('.window-chrome-row [data-nav="toggle-sidebar"]') ??
            document.querySelector('.sidebar [data-nav="toggle-sidebar"]');
          toggle?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        })()`,
      );
      await delay(500);
    };
    const dragDivider = async (steps) => {
      const start = await measure();
      if (!start.handle) throw new Error("divider not found");
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: start.handle.x,
        y: start.handle.y,
        button: "left",
        clickCount: 1,
        buttons: 1,
      });
      let minMain = Infinity;
      for (let index = 1; index <= steps; index += 1) {
        const x = Math.max(40, start.handle.x - index * 30);
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x,
          y: start.handle.y,
          button: "left",
          buttons: 1,
        });
        await delay(50);
        const sample = await measure();
        if (typeof sample.main === "number") minMain = Math.min(minMain, sample.main);
        if (sample.windowWidth !== start.windowWidth) {
          return { start, after: sample, minMain, windowChanged: true };
        }
      }
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: 40,
        y: start.handle.y,
        button: "left",
        clickCount: 1,
        buttons: 0,
      });
      await delay(600);
      return { start, after: await measure(), minMain, windowChanged: false };
    };
    // Moves the inner divider by a signed step per frame; positive steps
    // narrow the panel. Reports the narrowest panel seen during the preview.
    const dragDividerBy = async (stepPx, steps) => {
      const start = await measure();
      if (!start.handle) throw new Error("divider not found");
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: start.handle.x,
        y: start.handle.y,
        button: "left",
        clickCount: 1,
        buttons: 1,
      });
      let minPanel = Infinity;
      let x = start.handle.x;
      for (let index = 1; index <= steps; index += 1) {
        x = start.handle.x + index * stepPx;
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseMoved",
          x,
          y: start.handle.y,
          button: "left",
          buttons: 1,
        });
        await delay(50);
        const sample = await measure();
        if (typeof sample.panel === "number") minPanel = Math.min(minPanel, sample.panel);
      }
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y: start.handle.y,
        button: "left",
        clickCount: 1,
        buttons: 0,
      });
      await delay(600);
      return { start, after: await measure(), minPanel };
    };

    await waitFor(
      () => cdp.evaluate(`!!document.querySelector(".main-pane")`),
      "app shell",
    );
    await waitFor(
      () => cdp.evaluate(`!document.querySelector(".startup-splash")`),
      "startup splash cleared",
    );
    await cdp.evaluate(`localStorage.setItem("pi.desktop.startupGuide", JSON.stringify({ completedVersion: 1 }))`);
    await rig(`window.__PI_DESKTOP__.ensureVisualFixtures()`);
    // The seeded workspace already holds more sessions than the capture fixture
    // is willing to add, so activate a seeded one: the shell needs an active
    // session before the work panel can open.
    await rig(
      `window.__PI_DESKTOP__.selectSession(${JSON.stringify(sidebarSeed.alphaSessionIds[0])})`,
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `document.querySelector(".app-work-panel-toggle")?.disabled === false`,
        ),
      "work-panel toggle enabled",
    );

    await cdp.evaluate(`window.__PI_DESKTOP__.skipStartupOverlays()`);
    await waitFor(() => cdp.evaluate(`!document.querySelector(".startup-guide-overlay, .update-cards-layer")`), "startup overlays closed");

    if (process.argv.includes("--sidebar-archive")) {
      // The focused test drives the real settings UI at a stable viewport.
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 1360, height: 1100, deviceScaleFactor: 1, mobile: false,
      });
      await checkSessionAutoArchive({ cdp, check, waitFor, sidebarSeed, closedArchive: true, artifactDir: process.env.PI_DESKTOP_LAYOUT_ARTIFACT_DIR });
      const failed = results.filter(entry => !entry.ok);
      console.log(`E2E-SIDEBAR-archive: ${results.length - failed.length}/${results.length} checks passed`);
      cleanup();
      clearTimeout(timeout);
      process.exit(failed.length ? 1 : 0);
    }

    if (process.argv.includes("--sidebar-resize")) {
      await checkSidebarResize({ cdp, check, waitFor, rig, measure, clickSidebarToggle });
      const failed = results.filter(entry => !entry.ok);
      console.log(`E2E-168: ${results.length - failed.length}/${results.length} checks passed`);
      cleanup();
      clearTimeout(timeout);
      process.exit(failed.length ? 1 : 0);
    }

    if (process.argv.includes("--sidebar-sessions")) {
      await checkSidebarFold({ cdp, check, waitFor, sidebarSeed, clickSidebarToggle });
      await checkSessionAutoArchive({ cdp, check, waitFor });
      const failed = results.filter(entry => !entry.ok);
      console.log(`E2E-SIDEBAR-sessions: ${results.length - failed.length}/${results.length} checks passed`);
      cleanup();
      clearTimeout(timeout);
      process.exit(failed.length ? 1 : 0);
    }

    if (process.argv.includes("--sidebar-only")) {
      await cdp.send("Page.enable");
      const previousDocument = await cdp.evaluate("performance.timeOrigin");
      await cdp.send("Page.reload", {});
      const projectKeys = JSON.stringify(sidebarSeed.keys);
      await waitFor(
        () => cdp.evaluate(`(() => {
          const keys = [...document.querySelectorAll("[data-sidebar-project-group]")]
            .map((element) => element.getAttribute("data-sidebar-project-group"));
          return performance.timeOrigin !== ${previousDocument} && !document.querySelector(".startup-splash") &&
            ${projectKeys}.every((key) => keys.includes(key));
        })()`),
        "all seeded project groups load for menu placement",
      );
      await checkSidebarProjectMenuPlacement({ cdp, check, waitFor });
      const failed = results.filter((entry) => !entry.ok);
      console.log(
        `E2E-SIDEBAR-menu-placement: ${results.length - failed.length}/${results.length} checks passed`,
      );
      cleanup();
      clearTimeout(timeout);
      process.exit(failed.length ? 1 : 0);
    }

    const baseline = await measure();
    check(
      baseline.sidebarKind === "sidebar" && baseline.main >= MAIN_PANE_MIN_WIDTH,
      "shell starts with an expanded sidebar and a valid MainChat width",
      JSON.stringify(baseline),
    );

    // Icon-only controls must render as squares in the live chrome, not only in
    // the stylesheet: `.icon-btn` takes its width from its label, so an
    // icon-only use states `.icon-btn-square`, and this is what proves the
    // geometry actually stuck once flex layout and the cascade have run.
    const iconControls = await cdp.evaluate(`(() => {
      const expected = parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue("--ds-control-size"),
      );
      const offenders = [];
      let measured = 0;
      for (const control of document.querySelectorAll(".icon-btn")) {
        if (control.textContent.trim() !== "") continue;
        const box = control.getBoundingClientRect();
        if (box.width === 0 && box.height === 0) continue;
        measured += 1;
        if (
          Math.round(box.width) !== Math.round(box.height) ||
          Math.abs(box.width - expected) > 1
        ) {
          offenders.push({
            classes: control.className,
            width: Math.round(box.width),
            height: Math.round(box.height),
          });
        }
      }
      return { expected, measured, offenders };
    })()`);
    check(
      Number.isFinite(iconControls.expected) &&
        iconControls.expected > 0 &&
        iconControls.measured > 0 &&
        iconControls.offenders.length === 0,
      "every rendered icon-only control is a square hit target",
      JSON.stringify(iconControls),
    );

    // 1. Opening the panel may not touch the native window.
    await rig(`window.__PI_DESKTOP__.openWorkPanel()`);
    await rig(`window.__PI_DESKTOP__.setWorkPanelWidth(720)`);
    const opened = await measure();
    check(
      opened.windowWidth === baseline.windowWidth,
      "opening the panel never changes the native window width",
      `window ${baseline.windowWidth} -> ${opened.windowWidth}`,
    );
    check(
      opened.main >= MAIN_PANE_MIN_WIDTH,
      "opening the panel respects the MainChat floor",
      JSON.stringify(opened),
    );
    check(
      opened.sidebarKind !== "sidebar",
      "the expanded sidebar yields when the panel would breach the floor",
      `sidebar=${opened.sidebar} kind=${opened.sidebarKind}`,
    );

    // 2. Divider drag with the sidebar expanded: floor holds mid-drag.
    await rig(`window.__PI_DESKTOP__.collapseWorkPanel()`);
    await delay(700);
    if ((await measure()).sidebarKind !== "sidebar") {
      await clickSidebarToggle();
    }
    await rig(`window.__PI_DESKTOP__.setWorkPanelWidth(244)`);
    await rig(`window.__PI_DESKTOP__.openWorkPanel()`);
    const dragStart = await measure();
    const drag = await dragDivider(26);
    check(
      dragStart.sidebarKind === "sidebar" && dragStart.main >= MAIN_PANE_MIN_WIDTH,
      "drag starts from an expanded sidebar",
      JSON.stringify(dragStart),
    );
    check(
      drag.minMain >= MAIN_PANE_MIN_WIDTH,
      "MainChat never drops below 450px during the drag preview",
      `min=${drag.minMain}`,
    );
    check(
      !drag.windowChanged &&
        drag.after.windowWidth === dragStart.windowWidth,
      "the drag never resizes the native window",
      `window ${dragStart.windowWidth} -> ${drag.after.windowWidth}`,
    );
    check(
      drag.after.sidebarKind !== "sidebar",
      "the expanded sidebar auto-collapses at the threshold",
      JSON.stringify(drag.after),
    );
    check(
      drag.after.panel <= Math.max(0, drag.after.windowWidth - MAIN_PANE_MIN_WIDTH),
      "the committed panel width stays inside the live budget",
      `panel=${drag.after.panel} budget=${Math.max(0, drag.after.windowWidth - MAIN_PANE_MIN_WIDTH)}`,
    );

    // 3. Reopen spends panel width first, otherwise targeting 460px.
    await rig(`window.__PI_DESKTOP__.setWorkPanelWidth(720)`);
    if ((await measure()).sidebarKind === "sidebar") {
      await clickSidebarToggle();
    }
    const collapsed = await measure();
    await clickSidebarToggle();
    const reopened = await measure();
    const expectedPanel = Math.max(
      1,
      Math.min(
        collapsed.panel,
        collapsed.windowWidth - reopened.sidebar - MAIN_PANE_REOPEN_TARGET_WIDTH,
      ),
    );
    check(
      reopened.sidebarKind === "sidebar" &&
        reopened.main >= MAIN_PANE_MIN_WIDTH &&
        (reopened.panel === collapsed.panel || reopened.panel === expectedPanel),
      "manual reopen spends panel width first, otherwise landing on the 460px target",
      `collapsed=${JSON.stringify(collapsed)} reopened=${JSON.stringify(reopened)}`,
    );
    check(
      reopened.main === MAIN_PANE_REOPEN_TARGET_WIDTH &&
        reopened.panel === expectedPanel,
      "the constrained reopen lands on the 460px MainChat target",
      `main=${reopened.main} panel=${reopened.panel}`,
    );

    // 3b. A narrow reopen only borrows panel width. An 866px viewport makes
    // the reopen squeeze the panel below its 244px minimum.
    const viewportHeight = await cdp.evaluate("window.innerHeight");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 866,
      height: viewportHeight,
      deviceScaleFactor: 0,
      mobile: false,
    });
    await delay(500);
    if ((await measure()).sidebarKind !== "sidebar") await clickSidebarToggle();
    // 360px does not fit beside the sidebar here, so the layout collapses it.
    await rig(`window.__PI_DESKTOP__.setWorkPanelWidth(360)`);
    if ((await measure()).sidebarKind === "sidebar") await clickSidebarToggle();
    const narrowCollapsed = await measure();
    await clickSidebarToggle();
    const narrowReopened = await measure();
    check(
      narrowCollapsed.panel === 360 &&
        narrowReopened.sidebarKind === "sidebar" &&
        narrowReopened.main === MAIN_PANE_REOPEN_TARGET_WIDTH &&
        narrowReopened.panel ===
          narrowReopened.windowWidth -
            narrowReopened.sidebar -
            MAIN_PANE_REOPEN_TARGET_WIDTH &&
        narrowReopened.panel < WORK_PANEL_MIN_WIDTH,
      "a narrow reopen shows the panel below its regular minimum",
      JSON.stringify({ narrowCollapsed, narrowReopened }),
    );
    const storedAfterNarrowReopen = await cdp.evaluate(
      `localStorage.getItem("pi.desktop.workPanel")`,
    );
    check(
      JSON.parse(storedAfterNarrowReopen ?? "{}").width === 360,
      "a narrow reopen keeps the stored preferred panel width",
      String(storedAfterNarrowReopen),
    );
    await clickSidebarToggle();
    await delay(400);
    const narrowRecollapsed = await measure();
    check(
      narrowRecollapsed.sidebarKind !== "sidebar" && narrowRecollapsed.panel === 360,
      "collapsing the sidebar again restores the preferred panel width",
      JSON.stringify(narrowRecollapsed),
    );
    const narrowShrink = await dragDividerBy(30, 12);
    check(
      narrowShrink.minPanel >= WORK_PANEL_MIN_WIDTH &&
        narrowShrink.after.panel === WORK_PANEL_MIN_WIDTH,
      "divider drags still stop at the 244px minimum after a narrow reopen",
      `min=${narrowShrink.minPanel} after=${narrowShrink.after.panel}`,
    );
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    await delay(500);
    if ((await measure()).sidebarKind !== "sidebar") await clickSidebarToggle();

    // 4. Closing the panel restores a layout-collapsed sidebar only.
    await rig(`window.__PI_DESKTOP__.setWorkPanelWidth(720)`);
    const pressed = await measure();
    await rig(`window.__PI_DESKTOP__.collapseWorkPanel()`);
    await delay(700);
    const restored = await measure();
    check(
      pressed.sidebarKind !== "sidebar" &&
        restored.sidebarKind === "sidebar" &&
        restored.main >= MAIN_PANE_MIN_WIDTH,
      "closing the panel restores the sidebar the layout collapsed",
      `pressed=${JSON.stringify(pressed)} restored=${JSON.stringify(restored)}`,
    );
    check(
      restored.windowWidth === baseline.windowWidth,
      "the whole flow keeps the native window width constant",
      `window ${baseline.windowWidth} -> ${restored.windowWidth}`,
    );

    const composer = await cdp.evaluate(`(() => {
      const stack = document.querySelector(".composer-stack");
      const bar = document.querySelector(".composer-toolbar");
      const left = document.querySelector(".composer-left");
      const right = document.querySelector(".composer-right");
      const modelChip = document.querySelector(".composer-model-thinking-chip");
      const modelLabel = document.querySelector(".composer-model-thinking-model");
      if (!stack || !bar || !left || !right || !modelChip || !modelLabel) return null;

      const originalWidth = stack.style.width;
      const originalTransition = stack.style.transition;
      stack.style.transition = "none";
      stack.style.width = "450px";
      const modelLabelStyles = getComputedStyle(modelLabel);
      const result = {
        width: Math.round(bar.getBoundingClientRect().width),
        clipped: bar.scrollWidth > bar.clientWidth + 1,
        sameRow:
          Math.round(left.getBoundingClientRect().top) ===
          Math.round(right.getBoundingClientRect().top),
        modelLabelHidden: modelLabelStyles.display === "none",
        modelChipWidth: Math.round(modelChip.getBoundingClientRect().width),
      };
      stack.style.width = originalWidth;
      stack.style.transition = originalTransition;
      return result;
    })()`);
    check(
      composer !== null &&
        composer.clipped === false &&
        composer.sameRow === true &&
        composer.modelLabelHidden === true &&
        composer.modelChipWidth <= 32,
      "the composer toolbar stays on one row and collapses the model to its icon at the 450px Composer floor",
      JSON.stringify(composer),
    );

    // 5. Preview (maximize) mode: MainChat yields its width to the panel.
    await rig(`window.__PI_DESKTOP__.openWorkPanel()`);
    await waitFor(
      () => cdp.evaluate(`!!document.querySelector('[data-testid="work-panel"]')`),
      "work panel mounted for preview mode",
    );
    await rig(`window.__PI_DESKTOP__.setWorkPanelWidth(500)`);
    await waitFor(
      () => cdp.evaluate(`!!document.querySelector(".work-panel-new-tab")`),
      "work panel new-tab action",
    );
    await cdp.evaluate(
      `document.querySelector(".work-panel-new-tab")?.click?.()`,
    );
    await waitFor(
      () => cdp.evaluate(`!!document.querySelector(".work-panel-tab")`),
      "work panel tab mounted before preview mode",
    );
    // The panel's `+`, maximize, and the viewport-fixed collapse toggle are one
    // button group. Only the rendered box proves it: a stylesheet contract
    // cannot catch a rule that re-states its own inset or divider.
    const panelActionGroup = await cdp.evaluate(`(() => {
      const actions = document.querySelector(".work-panel-actions");
      const maximize = document.querySelector(".work-panel-maximize");
      const toggle = document.querySelector(".app-work-panel-toggle");
      if (!actions || !maximize || !toggle) return null;
      const actionsStyle = getComputedStyle(actions);
      return {
        tokenGap: parseFloat(
          getComputedStyle(document.documentElement).getPropertyValue(
            "--ds-work-panel-control-gap",
          ),
        ),
        groupGap: parseFloat(actionsStyle.rowGap),
        gapToToggle: Math.round(
          toggle.getBoundingClientRect().left - maximize.getBoundingClientRect().right,
        ),
        borderRight: parseFloat(actionsStyle.borderRightWidth),
        paddingRight: parseFloat(actionsStyle.paddingRight),
        marginRight: parseFloat(actionsStyle.marginRight),
      };
    })()`);
    check(
      panelActionGroup !== null &&
        Number.isFinite(panelActionGroup.tokenGap) &&
        panelActionGroup.tokenGap > 0 &&
        panelActionGroup.groupGap === panelActionGroup.tokenGap &&
        Math.abs(panelActionGroup.gapToToggle - panelActionGroup.tokenGap) <= 1 &&
        panelActionGroup.borderRight === 0 &&
        panelActionGroup.paddingRight === 0 &&
        panelActionGroup.marginRight === 0,
      "the panel actions and the fixed collapse toggle share one control gap",
      JSON.stringify(panelActionGroup),
    );
    const beforeMaximize = await measure();
    await cdp.evaluate(
      `document.querySelector(".work-panel-maximize")?.dispatchEvent(new MouseEvent("click", { bubbles: true }))`,
    );
    await delay(700);
    const maximizing = await measure();
    const expectedMaximized =
      maximizing.windowWidth -
      (maximizing.sidebarKind === "sidebar" ? maximizing.sidebar ?? 0 : 0);
    check(
      maximizing.main === null && maximizing.panel === expectedMaximized,
      "preview mode hides MainChat and hands its width to the panel",
      JSON.stringify(maximizing),
    );
    check(
      maximizing.windowWidth === beforeMaximize.windowWidth,
      "preview mode never resizes the native window",
      `window ${beforeMaximize.windowWidth} -> ${maximizing.windowWidth}`,
    );

    // CSS geometry and DOM behavior are not proof of native titlebar hit testing.
    const checkPreviewHitRegions = async (label) => {
      const geometry = await cdp.evaluate(`(() => {
        const row = document.querySelector(".window-chrome-row");
        const spacer = document.querySelector(".window-chrome-drag");
        const header = document.querySelector(".work-panel-header");
        const actions = [...row.querySelectorAll("[data-nav]")];
        const headerBox = header.getBoundingClientRect();
        const firstTab = document.querySelector(".work-panel-tab");
        const controls = document.querySelector(".window-controls");
        const sidebar = document.querySelector(".sidebar");
        const platform = document.documentElement.dataset.platform;
        const inset = parseFloat(getComputedStyle(row).paddingLeft);
        const actionRight = Math.max(...actions.map(el => el.getBoundingClientRect().right));
        return {
          headerLeft: headerBox.left,
          headerRight: headerBox.right,
          actionRight,
          leftClear: actions.length > 0 && headerBox.left >= actionRight + 8,
          insetClear: actions[0].getBoundingClientRect().left >= (sidebar?.getBoundingClientRect().right ?? 0) + inset,
          rightClear: headerBox.right <= window.innerWidth -
            (platform === "win32" || platform === "linux" ? 120 : 0) &&
            (!controls || headerBox.right <= controls.getBoundingClientRect().left),
          tabClear: !firstTab || firstTab.getBoundingClientRect().left >= actionRight + 8,
          rowRegion: getComputedStyle(row).webkitAppRegion,
          spacerRegion: getComputedStyle(spacer).webkitAppRegion,
          headerRegion: getComputedStyle(header).webkitAppRegion,
          passThrough: getComputedStyle(row).pointerEvents === "none",
          actionsInteractive: actions.every(el => getComputedStyle(el).pointerEvents === "auto" && getComputedStyle(el).webkitAppRegion === "no-drag"),
        };
      })()`);
      check(
        geometry.leftClear && geometry.insetClear && geometry.rightClear && geometry.tabClear &&
          geometry.rowRegion === "none" && geometry.spacerRegion === "none" &&
          geometry.headerRegion === "drag" && geometry.passThrough && geometry.actionsInteractive,
        `preview header border box excludes shell controls (${label}; geometry only)`,
        JSON.stringify(geometry),
      );
    };
    const originalPlatform = await cdp.evaluate(`document.documentElement.dataset.platform`);
    const originalFullscreen = await cdp.evaluate(`document.documentElement.dataset.fullscreen`);
    for (const platform of ["darwin", "win32", "linux"]) {
      for (const fullscreen of [false, true]) {
        await cdp.evaluate(`document.documentElement.dataset.platform = ${JSON.stringify(platform)}; document.documentElement.dataset.fullscreen = "${fullscreen}"`);
        for (let state = 0; state < 2; state += 1) {
          await checkPreviewHitRegions(`${platform}, fullscreen=${fullscreen}, sidebar=${(await measure()).sidebarKind}`);
          await clickSidebarToggle();
        }
      }
    }
    await cdp.evaluate(`document.documentElement.dataset.platform = ${JSON.stringify(originalPlatform)}; ${originalFullscreen === undefined ? "delete document.documentElement.dataset.fullscreen" : `document.documentElement.dataset.fullscreen = ${JSON.stringify(originalFullscreen)}`}`);
    const previewActions = await cdp.evaluate(`(() => {
      const row = document.querySelector(".window-chrome-row");
      const firstAction =
        document.querySelector('.window-chrome-row [data-nav="toggle-sidebar"]') ??
        document.querySelector('.window-chrome-row [data-nav="new-task"]');
      const firstActionBox = firstAction?.getBoundingClientRect();
      return {
        platform: window.piDesktop?.platform ?? "unknown",
        fullscreen: document.documentElement.dataset.fullscreen === "true",
        firstActionLeft: firstActionBox ? Math.round(firstActionBox.left) : null,
        // Read the reserve as the layout resolved it instead of restating the
        // number: preview mode runs with the sidebar collapsed, so this row owns
        // the macOS traffic-light reserve.
        leadInset:
          row && !row.classList.contains("sidebar-expanded")
            ? Math.round(parseFloat(getComputedStyle(row).paddingLeft))
            : null,
        newTask: !!document.querySelector('.window-chrome-row [data-nav="new-task"]'),
        sidebarToggle:
          !!document.querySelector('.window-chrome-row [data-nav="toggle-sidebar"]') ||
          !!document.querySelector('.sidebar [data-nav="toggle-sidebar"]'),
        controls: !!document.querySelector(".window-controls"),
      };
    })()`);
    check(
      previewActions.newTask &&
        previewActions.sidebarToggle &&
        (previewActions.controls || previewActions.platform === "darwin") &&
        (previewActions.platform !== "darwin" ||
          previewActions.fullscreen ||
          // 88 = the native cluster's right edge (76) plus the shell's 12px gap.
          (previewActions.firstActionLeft !== null &&
            previewActions.leadInset !== null &&
            previewActions.leadInset >= 88 &&
            previewActions.firstActionLeft >= previewActions.leadInset)),
      "preview mode keeps new-task, sidebar, and window controls available",
      JSON.stringify(previewActions),
    );
    await cdp.evaluate(
      `document.querySelector(".work-panel-maximize")?.dispatchEvent(new MouseEvent("click", { bubbles: true }))`,
    );
    await delay(700);
    const restoredAfterMaximize = await measure();
    check(
      restoredAfterMaximize.panel === beforeMaximize.panel &&
        restoredAfterMaximize.main === beforeMaximize.main &&
        restoredAfterMaximize.sidebarKind === beforeMaximize.sidebarKind,
      "leaving preview mode restores the previous three-column widths",
      `before=${JSON.stringify(beforeMaximize)} after=${JSON.stringify(restoredAfterMaximize)}`,
    );

    // Preview chrome actions must remain usable while MainChat is absent.
    await cdp.evaluate(
      `document.querySelector(".work-panel-maximize")?.dispatchEvent(new MouseEvent("click", { bubbles: true }))`,
    );
    await waitFor(
      () => cdp.evaluate(`!!document.querySelector('.window-chrome-row [data-nav="new-task"]')`),
      "preview new-task action",
    );
    await cdp.evaluate(
      `document.querySelector('.window-chrome-row [data-nav="new-task"]')?.click?.()`,
    );
    await waitFor(
      () =>
        cdp.evaluate(
          `!!document.querySelector(".main-pane") && !document.querySelector(".app-shell.work-panel-maximized")`,
        ),
      "new task exits preview mode",
    );
    check(
      (await cdp.evaluate(`!!document.querySelector(".composer-input")`)) === true,
      "new task leaves a usable composer after preview mode",
    );
    if ((await measure()).sidebarKind !== "sidebar") await clickSidebarToggle();
    await waitFor(
      () => cdp.evaluate(`!!document.querySelector('[data-nav="plugins"]')`),
      "sidebar navigation after preview mode",
    );
    await cdp.evaluate(`document.querySelector('[data-nav="plugins"]')?.click?.()`);
    await waitFor(
      () =>
        cdp.evaluate(
          `!!document.querySelector(".plugins-page") && !!document.querySelector(".main-pane") && !document.querySelector(".app-shell.work-panel-maximized")`,
        ),
      "plugin route remains visible after preview mode",
    );
    // E2E: a plugin modal covers the window chrome. The 46px band is an opaque
    // absolute row, and the route surface must not hold a stacking context that
    // leaves the modal's veil underneath it — that is what put the band over
    // the install consent. The viewport-fixed work-panel toggle sits inside the
    // band and used to paint over the veil too; it must not any more.
    // Measure after the entrance: opacity animation still creates a stacking
    // context while it is in effect, even without a fill.
    await waitFor(
      () =>
        cdp.evaluate(`(() => {
          const surface = document.querySelector(".route-surface");
          if (!surface) return false;
          const animations = surface.getAnimations();
          return animations.length === 0
            || animations.every((animation) => animation.playState === "finished");
        })()`),
      "plugin route entrance finished",
    );
    await cdp.evaluate(`document.querySelector(".plugins-header-menu")?.click?.()`);
    await waitFor(
      () =>
        cdp.evaluate(
          `!!document.querySelector('[role="menuitem"][data-action="newFromTemplate"]')`,
        ),
      "plugins overflow newFromTemplate item",
    );
    await cdp.evaluate(
      `document.querySelector('[role="menuitem"][data-action="newFromTemplate"]')?.click?.()`,
    );
    await waitFor(
      () => cdp.evaluate(`!!document.querySelector(".plugins-modal-backdrop")`),
      "plugin template modal",
    );
    const modalCoverage = await cdp.evaluate(`(() => {
      const veil = document.querySelector(".plugins-modal-backdrop");
      if (!veil) return { opened: false };
      const toggle = document.querySelector(".app-work-panel-toggle");
      const toggleBox = toggle?.getBoundingClientRect();
      const toggleStack = toggleBox
        ? document.elementsFromPoint(
            toggleBox.left + toggleBox.width / 2,
            toggleBox.top + toggleBox.height / 2,
          )
        : [];
      // The band opts out of pointer events, so it is made an explicit target
      // for this one measurement and put back afterwards.
      const band = document.querySelector(".main-titlebar");
      const previous = band?.style.pointerEvents ?? "";
      if (band) band.style.pointerEvents = "auto";
      const bandBox = band?.getBoundingClientRect();
      const bandStack = bandBox
        ? document.elementsFromPoint(
            bandBox.left + bandBox.width / 2,
            bandBox.top + bandBox.height / 2,
          )
        : [];
      if (band) band.style.pointerEvents = previous;
      return {
        opened: true,
        veilIsTopmostAtToggle: toggleStack[0] === veil,
        toggleTopmost: (toggleStack[0]?.className ?? toggleStack[0]?.tagName ?? "").toString().slice(0, 40),
        bandIsTopmost: bandStack[0] === band,
        bandTopmost: (bandStack[0]?.className ?? bandStack[0]?.tagName ?? "").toString().slice(0, 40),
      };
    })()`);
    check(
      modalCoverage.opened === true,
      "a plugin modal opens over the plugins route",
      JSON.stringify(modalCoverage),
    );
    check(
      modalCoverage.veilIsTopmostAtToggle === true,
      "the modal veil covers the work-panel toggle in the titlebar band",
      JSON.stringify(modalCoverage),
    );
    check(
      modalCoverage.bandIsTopmost === false,
      "the titlebar band does not paint over the modal veil",
      JSON.stringify(modalCoverage),
    );
    await cdp.evaluate(
      `document.querySelector('.plugins-modal-backdrop .plugins-modal-actions [data-action="cancel"]')?.click?.()`,
    );
    await waitFor(
      () => cdp.evaluate(`!document.querySelector(".plugins-modal-backdrop")`),
      "plugin modal closed",
    );
    check(true, "the plugin modal closes and leaves the route clean");
    // Once Extensions is active the footer Plugins button reuses the existing
    // Back action, so a second activation returns to the previous destination
    // (E2E-NAV-plugins-button-goes-back).
    await cdp.evaluate(`document.querySelector('[data-nav="plugins"]')?.click?.()`);
    await waitFor(
      () =>
        cdp.evaluate(
          `!document.querySelector(".plugins-page") && !!document.querySelector(".conversation-topbar")`,
        ),
      "second Plugins activation returns to the previous destination",
    );
    await cdp.evaluate(`document.querySelector('[data-nav="home"]')?.click?.()`);
    await waitFor(
      () =>
        cdp.evaluate(
          `!!document.querySelector(".conversation-topbar") && !!document.querySelector(".main-pane")`,
        ),
      "home route returns after preview navigation",
    );
    await rig(`window.__PI_DESKTOP__.openWorkPanel()`);
    await waitFor(
      () => cdp.evaluate(`!!document.querySelector('[data-testid="work-panel"]')`),
      "work panel remounted after preview navigation",
    );
    await rig(`window.__PI_DESKTOP__.setWorkPanelWidth(500)`);

    // 6. Preview-mode details: inert divider, sidebar interop, persistence.
    const storedBefore = await cdp.evaluate(
      `localStorage.getItem("pi.desktop.workPanel")`,
    );
    await cdp.evaluate(
      `document.querySelector(".work-panel-maximize")?.dispatchEvent(new MouseEvent("click", { bubbles: true }))`,
    );
    await delay(700);
    const previewState = await measure();
    const divider = await cdp.evaluate(`(() => {
      const el = document.querySelector(".work-panel-resize");
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return {
        disabled: el.getAttribute("aria-disabled"),
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
      };
    })()`);
    check(
      divider?.disabled === "true",
      "the divider is inert while preview mode is on",
      JSON.stringify(divider),
    );
    if (divider) {
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x: divider.x,
        y: divider.y,
        button: "left",
        clickCount: 1,
        buttons: 1,
      });
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: Math.max(20, divider.x - 300),
        y: divider.y,
        button: "left",
        buttons: 1,
      });
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x: Math.max(20, divider.x - 300),
        y: divider.y,
        button: "left",
        clickCount: 1,
        buttons: 0,
      });
      await delay(500);
    }
    const afterDividerDrag = await measure();
    check(
      afterDividerDrag.main === null && afterDividerDrag.panel === previewState.panel,
      "dragging the divider in preview mode leaves the layout untouched",
      JSON.stringify(afterDividerDrag),
    );
    const storedAfterPreview = await cdp.evaluate(
      `localStorage.getItem("pi.desktop.workPanel")`,
    );
    check(
      storedBefore === storedAfterPreview,
      "entering preview mode never rewrites the persisted preferred width",
      `${storedBefore} -> ${storedAfterPreview}`,
    );
    // The preview shell keeps the sidebar action available either in its
    // window-level row (collapsed) or in the expanded sidebar header. Exercise
    // the visible control so persistence is checked across a real UI action.
    await clickSidebarToggle();
    const previewWithSidebar = await measure();
    check(
      previewWithSidebar.main === null &&
        previewWithSidebar.sidebarKind === "sidebar" &&
        previewWithSidebar.panel ===
          previewWithSidebar.windowWidth - (previewWithSidebar.sidebar ?? 0),
      "preview mode keeps the panel full-width when the sidebar is reopened",
      JSON.stringify(previewWithSidebar),
    );
    const storedAfterReopen = await cdp.evaluate(
      `localStorage.getItem("pi.desktop.workPanel")`,
    );
    // Preview is transient: reopening the sidebar changes only the current
    // rectangle and must not rewrite the user's preferred width.
    check(
      storedAfterReopen === storedAfterPreview,
      "reopening the sidebar from preview mode preserves the preferred width",
      `${storedAfterPreview} -> ${storedAfterReopen}`,
    );
    await rig(`window.__PI_DESKTOP__.collapseWorkPanel()`);
    await delay(900);
    const closedFromPreview = await measure();
    check(
      closedFromPreview.main !== null &&
        closedFromPreview.panel === null &&
        closedFromPreview.windowWidth === previewState.windowWidth,
      "closing the panel leaves preview mode and restores the shell",
      JSON.stringify(closedFromPreview),
    );

    const e2eChromeSettle = async (ms) => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    };
    const e2eChromeProbe = `(() => {
      const band = document.querySelector(".window-chrome-row");
      const controls = document.querySelector(".window-controls");
      const sidebar = document.querySelector(".sidebar, .sidebar-rail");
      const handle = document.querySelector(".sidebar-resize-handle");
      const panel = document.querySelector('[data-testid="work-panel"]');
      const panelHeader = document.querySelector(".work-panel-header");
      const panelTabStrip = document.querySelector(".work-panel-tab-strip");
      const firstPanelTab = document.querySelector(".work-panel-tab");
      const controlsBox = controls ? controls.getBoundingClientRect() : null;
      const firstAction =
        document.querySelector('.window-chrome-row [data-nav="toggle-sidebar"]') ??
        document.querySelector('.window-chrome-row [data-nav="new-task"]');
      const firstActionBox = firstAction?.getBoundingClientRect();
      // Read the reserve as the layout resolved it instead of restating the
      // number: preview mode runs with the sidebar collapsed, so this row owns
      // the macOS traffic-light reserve.
      const bandInset =
        band && !band.classList.contains("sidebar-expanded")
          ? Math.round(parseFloat(getComputedStyle(band).paddingLeft))
          : null;
      const previewActionGroup = document.querySelector(
        ".window-chrome-row .titlebar-nav",
      );
      const previewActionGroupBox = previewActionGroup?.getBoundingClientRect();
      return {
        bandZ: band ? Number(getComputedStyle(band).zIndex) : null,
        bandHeight: band ? Math.round(band.getBoundingClientRect().height) : null,
        bandPointerEvents: band ? getComputedStyle(band).pointerEvents : null,
        platform: window.piDesktop?.platform ?? "unknown",
        fullscreen: document.documentElement.dataset.fullscreen === "true",
        firstActionLeft: firstActionBox ? Math.round(firstActionBox.left) : null,
        bandInset,
        controlsPosition: controls ? getComputedStyle(controls).position : null,
        controlsOnScreen: controlsBox
          ? controlsBox.width > 0 && controlsBox.right <= window.innerWidth + 1
          : null,
        newTask: !!document.querySelector('.window-chrome-row [data-nav="new-task"]'),
        sidebarToggle:
          !!document.querySelector('.window-chrome-row [data-nav="toggle-sidebar"]') ||
          !!document.querySelector('.sidebar [data-nav="toggle-sidebar"]'),
        panelToggle: !!document.querySelector(".app-work-panel-toggle"),
        sidebarWidth: sidebar ? Math.round(sidebar.getBoundingClientRect().width) : null,
        handleVisible: handle ? getComputedStyle(handle).display !== "none" : false,
        storedWidth: window.localStorage.getItem("pi.desktop.sidebarWidth"),
        previewActionGroupRight: previewActionGroupBox
          ? Math.round(previewActionGroupBox.right)
          : null,
        panelHeaderPaddingLeft: panelHeader
          ? Math.round(parseFloat(getComputedStyle(panelHeader).paddingLeft))
          : null,
        panelTabStripLeft: panelTabStrip
          ? Math.round(panelTabStrip.getBoundingClientRect().left)
          : null,
        panelFirstTabLeft: firstPanelTab
          ? Math.round(firstPanelTab.getBoundingClientRect().left)
          : null,
        panelWidth: panel ? Math.round(panel.getBoundingClientRect().width) : null,
        main: !!document.querySelector(".main-pane"),
      };
    })()`;

    const e2eChromeSidebar = await cdp.evaluate(e2eChromeProbe);
    check(
      e2eChromeSidebar.sidebarWidth === null || e2eChromeSidebar.sidebarWidth === 275,
      "sidebar defaults to 275px when no preference is stored",
      JSON.stringify(e2eChromeSidebar),
    );
    check(
      e2eChromeSidebar.sidebarWidth === null || e2eChromeSidebar.handleVisible === true,
      "the expanded sidebar edge is a resize affordance",
      JSON.stringify(e2eChromeSidebar),
    );
    check(
      e2eChromeSidebar.storedWidth === null,
      "no sidebar width preference is stored at launch",
      JSON.stringify(e2eChromeSidebar),
    );

    await cdp.evaluate(`document.querySelector(".app-work-panel-toggle")?.click?.()`);
    await e2eChromeSettle(900);
    await cdp.evaluate(`document.querySelector(".work-panel-maximize")?.click?.()`);
    await e2eChromeSettle(900);
    const e2eChromePreview = await cdp.evaluate(e2eChromeProbe);
    check(
      e2eChromePreview.main === false && e2eChromePreview.panelWidth !== null,
      "preview mode keeps the panel and drops the center column",
      JSON.stringify(e2eChromePreview),
    );
    check(
      e2eChromePreview.bandZ !== null && e2eChromePreview.bandZ > 20,
      "the preview band outranks the work panel so its buttons stay visible",
      JSON.stringify(e2eChromePreview),
    );
    check(
      e2eChromePreview.bandHeight === 46 && e2eChromePreview.bandPointerEvents === "none",
      "the preview band is a 46px pass-through strip",
      JSON.stringify(e2eChromePreview),
    );
    check(
      e2eChromePreview.platform !== "darwin" ||
        e2eChromePreview.fullscreen ||
        // 88 = the native cluster's right edge (76) plus the shell's 12px gap.
        (e2eChromePreview.firstActionLeft !== null &&
          e2eChromePreview.bandInset !== null &&
          e2eChromePreview.bandInset >= 88 &&
          e2eChromePreview.firstActionLeft >= e2eChromePreview.bandInset),
      "preview actions clear the macOS traffic-light hit area",
      JSON.stringify(e2eChromePreview),
    );
    await checkPreviewHitRegions("reopened preview");
    check(
      e2eChromePreview.platform === "darwin" ||
        (e2eChromePreview.controlsPosition === "fixed" &&
          e2eChromePreview.controlsOnScreen === true),
      "system buttons keep their ordinary seat while previewing",
      JSON.stringify(e2eChromePreview),
    );
    check(
      e2eChromePreview.panelToggle === true,
      "the panel toggle stays in the top row while previewing",
      JSON.stringify(e2eChromePreview),
    );
    check(
      e2eChromePreview.newTask === true && e2eChromePreview.sidebarToggle === true,
      "preview mode keeps new-task and sidebar navigation controls",
      JSON.stringify(e2eChromePreview),
    );
    await cdp.evaluate(`document.querySelector(".work-panel-maximize")?.click?.()`);
    await e2eChromeSettle(900);

    await rig(`window.__PI_DESKTOP__.collapseWorkPanel()`);
    const originalTheme = await cdp.evaluate(`document.documentElement.dataset.theme`);
    const routeActionSelector = ".main-titlebar .title-nav-btn";
    const readChromeAction = (selector) => cdp.evaluate(`(() => {
      const control = document.querySelector(${JSON.stringify(selector)});
      if (!control) throw new Error("Chrome action missing");
      const box = control.getBoundingClientRect();
      const style = getComputedStyle(control);
      return {
        width: box.width, height: box.height,
        x: box.left + box.width / 2, y: box.top + box.height / 2,
        background: style.backgroundColor, color: style.color,
        radius: style.borderRadius, border: style.borderWidth,
        display: style.display, align: style.alignItems, justify: style.justifyContent,
        flex: style.flex, cursor: style.cursor,
        hovered: control.matches(":hover"),
      };
    })()`);
    const movePointer = async (x, y) => {
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await delay(220);
    };
    for (const route of ["plugins", "scheduled"]) {
      if ((await measure()).sidebarKind !== "sidebar") await clickSidebarToggle();
      await rig(`window.__PI_DESKTOP__.setPage(${JSON.stringify(route)})`);
      await waitFor(
        () => cdp.evaluate(`!!document.querySelector(".route-page .page-frame") && !!document.querySelector(".main-titlebar")`),
        `${route} route mounted`,
      );
      await clickSidebarToggle();
      await waitFor(
        () => cdp.evaluate(`!document.querySelector(".sidebar") && document.querySelectorAll(${JSON.stringify(routeActionSelector)}).length === 2`),
        `${route} collapsed-sidebar actions`,
      );
      check(
        await cdp.evaluate(`!document.querySelector(".window-chrome-row")`),
        `${route} exercises the ordinary titlebar, not preview chrome`,
      );
      for (const theme of ["light", "dark"]) {
        await cdp.evaluate(`window.__PI_DESKTOP__.setThemeAttr(${JSON.stringify(theme)})`);
        await movePointer(500, 300);
        const reference = await readChromeAction(".app-work-panel-toggle");
        await movePointer(reference.x, reference.y);
        const referenceHover = await readChromeAction(".app-work-panel-toggle");
        check(
          reference.background === "rgba(0, 0, 0, 0)" &&
            referenceHover.hovered && referenceHover.background !== reference.background,
          `${route}/${theme} shared chrome reference has transparent rest and hover wash`,
          JSON.stringify({ reference, referenceHover }),
        );
        for (const action of ["toggle-sidebar", "new-task"]) {
          const selector = `${routeActionSelector}[data-nav="${action}"]`;
          await movePointer(500, 300);
          const rest = await readChromeAction(selector);
          check(
            Math.abs(rest.width - 28) < 0.1 && Math.abs(rest.height - 28) < 0.1 &&
              ["background", "color", "radius", "border", "display", "align", "justify", "flex", "cursor"].every(
                (property) => rest[property] === reference[property],
              ),
            `${route}/${theme} ${action} shares the rendered 28px chrome target and rest style`,
            JSON.stringify(rest),
          );
          await movePointer(rest.x, rest.y);
          const hover = await readChromeAction(selector);
          check(
            hover.hovered && hover.background === referenceHover.background &&
              hover.color === referenceHover.color &&
              hover.width === rest.width && hover.height === rest.height,
            `${route}/${theme} ${action} shares the hover wash without changing geometry (CDP)`,
            JSON.stringify(hover),
          );
        }
      }
      await cdp.evaluate(`document.querySelector('${routeActionSelector}[data-nav="toggle-sidebar"]').click()`);
      await waitFor(
        () => cdp.evaluate(`!!document.querySelector(".sidebar:not(.is-exiting)") && !document.querySelector(${JSON.stringify(routeActionSelector)})`),
        `${route} sidebar reopens through its titlebar action`,
      );
      check(true, `${route} titlebar sidebar action reopens navigation (DOM)`);
      await clickSidebarToggle();
      await waitFor(
        () => cdp.evaluate(`!document.querySelector(".sidebar") && !!document.querySelector('${routeActionSelector}[data-nav="new-task"]')`),
        `${route} new-task action after recollapse`,
      );
      await cdp.evaluate(`document.querySelector('${routeActionSelector}[data-nav="new-task"]').click()`);
      await waitFor(
        () => cdp.evaluate(`!!document.querySelector(".conversation-topbar") && !!document.querySelector(".composer-input:not(:disabled)") && !document.querySelector(".route-page")`),
        `${route} new task returns to an editable chat composer`,
      );
      check(true, `${route} titlebar new-task action returns to chat (DOM)`);
    }
    await cdp.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(originalTheme)}`);

    await checkSidebarFold({ cdp, check, waitFor, sidebarSeed, clickSidebarToggle });

    await checkSidebarSettings({
      cdp, check, waitFor, artifactDir: process.env.PI_DESKTOP_LAYOUT_ARTIFACT_DIR,
    });

    const crashSentinel = `renderer-crash-${Date.now()}`;
    await cdp.evaluate(
      `window.__PI_E2E_RENDERER_CRASH_SENTINEL = ${JSON.stringify(crashSentinel)}`,
    );
    void cdp.send("Page.crash").catch(() => undefined);
    let recoveryCdp = cdp;
    const recoveryState = await waitFor(async () => {
      if (recoveryCdp.closed) {
        const page = (await listTargets(cdpPort).catch(() => [])).find(
          (candidate) => candidate.type === "page" && candidate.id === target.id,
        );
        if (!page?.webSocketDebuggerUrl) return false;
        const connected = await CdpClient.connect(page.webSocketDebuggerUrl).catch(
          () => null,
        );
        if (!connected) return false;
        recoveryCdp = connected;
        activeCdp = recoveryCdp;
        await recoveryCdp.send("Runtime.enable").catch(() => undefined);
      }
      const state = await recoveryCdp
        .evaluate(`({
          sentinel: window.__PI_E2E_RENDERER_CRASH_SENTINEL,
          chatSurface: Boolean(document.querySelector('.chat-surface')),
          splash: Boolean(document.querySelector('.startup-splash')),
        })`)
        .catch(() => null);
      return state?.chatSurface && !state.splash && state.sentinel !== crashSentinel
        ? state
        : false;
    }, "the renderer automatically reloads after a crash", 90_000);
    const recoveredTarget = (await listTargets(cdpPort).catch(() => [])).find(
      (candidate) => candidate.type === "page" && candidate.id === target.id,
    );
    check(
      recoveryState.chatSurface && recoveredTarget?.id === target.id,
      "the existing app window restores the chat after a renderer crash",
      JSON.stringify({ recoveryState, targetId: recoveredTarget?.id }),
    );
    const diagnostics = await readFile(
      join(dataDir, "logs", "app", "diagnostics.log"),
      "utf8",
    ).catch(() => "");
    const rendererRecoveryLog = diagnostics
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .find(
        (entry) =>
          entry?.event === "renderer.process.gone" && entry.data?.reloaded === true,
      );
    check(
      Boolean(rendererRecoveryLog?.data?.reason),
      "renderer crash recovery records the exit reason and reload decision",
      JSON.stringify(rendererRecoveryLog),
    );

    await checkSidebarRowStates({ cdp: recoveryCdp, check, waitFor, seed: sidebarSeed });

    const failed = results.filter((entry) => !entry.ok);
    console.log(
      `\nE2E-LAYOUT-three-column-width-priority: ${results.length - failed.length}/${results.length} checks passed`,
    );
    if (failed.length) {
      for (const entry of failed) {
        console.error(`FAILED ${entry.label} — ${entry.detail}`);
      }
      cleanup();
      clearTimeout(timeout);
      process.exit(1);
    }
    cleanup();
    clearTimeout(timeout);
    process.exit(0);
  } catch (error) {
    console.error(`FAIL three-column layout — ${error.message}`);
    try {
      if (activeCdp) {
        console.error("--- renderer console tail ---");
        for (const line of activeCdp.console.slice(-12)) console.error(line);
        const dump = await activeCdp.evaluate(`({
          body: (document.body?.innerText || "").slice(0, 300),
          shell: !!document.querySelector(".app-shell"),
          splash: !!document.querySelector(".startup-splash"),
          main: !!document.querySelector(".main-pane"),
          panel: !!document.querySelector('[data-testid="work-panel"]'),
        })`);
        console.error("--- renderer state ---", JSON.stringify(dump));
      }
    } catch {}
    console.error(output.slice(-2_000));
    cleanup();
    clearTimeout(timeout);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
