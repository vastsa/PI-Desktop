/**
 * Isolated Electron user path for a sidebar plugin page (issue #2472): the
 * production PluginPage over the production store, with only the preload
 * bridge controlled. A page that fails to load offers a retry that opens it
 * again; host overlays detach the native page and closing them attaches it
 * again; a page whose view is gone says so instead of showing a blank area.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixtureSource = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { CollapsedTitlebarActions } from "../../apps/desktop/src/features/app/chrome";
import { TooltipButton } from "../../apps/desktop/src/components/ui";
import { IconPanel, IconPanelOpen } from "../../apps/desktop/src/components/icons";
import { PluginPage } from "../../apps/desktop/src/features/plugin-pages/PluginPage";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const REF = "acme.tools/board";
const view = { pluginId: "acme.tools", viewId: "board", ref: REF, title: "Board", pluginName: "Acme Tools", order: 0, placement: "sidebar", scope: "global" };
const opens = [];
const visibility = [];
let failNextOpen = true;
window.piDesktop = {
  platform: "darwin",
  channels: IPC,
  on() { return () => {}; },
  async invoke(channel, payload) {
    if (channel === IPC.invoke.pluginViewOpen) {
      opens.push(payload);
      if (failNextOpen) {
        failNextOpen = false;
        return { ok: false, error: { code: "PLUGIN_UNAVAILABLE", message: "plugin is not running" } };
      }
      return { ok: true, data: null };
    }
    if (channel === IPC.invoke.pluginViewSetVisible) visibility.push(payload.visible);
    return { ok: true, data: null };
  },
};

const i18n = createInstance();
const frame = () => new Promise(requestAnimationFrame);
async function settle() { for (let i = 0; i < 4; i += 1) await frame(); }

window.pluginPageProbe = async () => {
  await i18n.init({ lng: "en", resources: { en: { translation: en } }, interpolation: { escapeValue: false } });
  useAppStore.setState({ pluginViews: [view], page: "pluginView", pluginViewRef: REF, activeSessionId: "s1", settingsOpen: false });
  const host = document.createElement("div");
  host.className = "app-shell sidebar-collapsed";
  host.style.cssText = "position:relative;height:600px;width:100vw;display:flex";
  document.body.append(host);
  const rootNode = createRoot(host);
  let toggleClicks = 0;
  const render = (ref) => flushSync(() => rootNode.render(
    React.createElement(I18nextProvider, { i18n },
      React.createElement("section", { className: "main-pane", style: { display: "flex", flex: 1, position: "relative", flexDirection: "column" } },
        React.createElement("div", { className: "main-titlebar" },
          React.createElement("div", { className: "main-titlebar-left no-drag" },
            React.createElement(CollapsedTitlebarActions, { onToggleSidebar: () => host.classList.remove("sidebar-collapsed"), onNewTask: () => {}, sidebarToggleShortcut: "" }))),
        React.createElement(PluginPage, { viewRef: ref })),
      // The AppShell owns this viewport-fixed TooltipButton on every ready route.
      React.createElement(TooltipButton, { type: "button", className: "app-work-panel-toggle no-drag",
        tooltip: "Toggle work panel", ariaLabel: "Toggle work panel", "aria-pressed": false,
        onClick: () => { toggleClicks += 1; } },
        React.createElement("span", { className: "app-work-panel-toggle-icon", "aria-hidden": true },
          React.createElement(IconPanel, { size: 15 }), React.createElement(IconPanelOpen, { size: 15 }))))));
  const result = {};
  try {
    render(REF);
    await settle();
    result.header = [host.querySelector(".plugin-page-title")?.textContent, host.querySelector(".plugin-page-owner")?.textContent];
    result.region = host.querySelector('[role="region"]')?.getAttribute("aria-label") ?? null;
    result.failedText = host.textContent.includes("This page could not be loaded.");
    const retry = [...host.querySelectorAll("button")].find((button) => button.textContent === "Try again");
    result.retryOffered = Boolean(retry);
    result.detachedWhileFailed = visibility.at(-1) !== true;
    // A global page serves no conversation.
    result.firstOpen = opens[0] ?? null;
    flushSync(() => retry?.click());
    await settle();
    result.opensAfterRetry = opens.length;
    result.surfaceAfterRetry = Boolean(host.querySelector(".work-plugin-view-surface"));
    result.attachedAfterRetry = visibility.at(-1) === true;

    useAppStore.setState({ settingsOpen: true });
    await settle();
    result.detachedForSettings = visibility.at(-1) === false;
    useAppStore.setState({ settingsOpen: false });
    await settle();
    result.reattachedAfterSettings = visibility.at(-1) === true;

    // A sidebar reveal with a subject location routes through the store's
    // openPluginPage and reaches pluginViewOpen with requestId, without tabId.
    useAppStore.getState().openPluginPage(REF, { location: "docs/spec.md" });
    await settle();
    result.revealLocationOpen = {
      location: opens.at(-1)?.location ?? null,
      hasRequestId: typeof opens.at(-1)?.requestId === "string" && opens.at(-1).requestId.length > 0,
      hasTabId: Boolean(opens.at(-1)?.tabId),
    };
    useAppStore.getState().openPluginPage(REF);
    await settle();
    result.plainEntryLocation = opens.at(-1)?.location ?? null;
    // Use the real host header, collapsed controls and stylesheet. Check all
    // three platform selectors in the actual Electron renderer; this does not
    // claim native Windows/Linux app-region testing on a Mac.
    result.chrome = [];
    result.closeAndToggle = [];
    const hitTest = (button) => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return [0.2, 0.5, 0.8].every((fraction) =>
        button.contains(document.elementFromPoint(x + width * fraction, y + height / 2)));
    };
    for (const platform of ["darwin", "win32", "linux"]) {
      document.documentElement.dataset.platform = platform;
      await settle();
      const header = host.querySelector(".plugin-page-header").getBoundingClientRect();
      const actions = host.querySelector(".main-titlebar-left").getBoundingClientRect();
      const close = host.querySelector(".plugin-page-close");
      result.chrome.push({
        platform,
        clearsActions: header.left >= actions.right,
        controlsHitTest: [...host.querySelectorAll(".main-titlebar-left button")].every((button) => {
          const bounds = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2));
        }),
        clearsWindowControls: platform === "darwin" || header.right <= host.getBoundingClientRect().right - 120,
        closeOffered: Boolean(close),
      });
      const toggle = host.querySelector(".app-work-panel-toggle");
      const pane = host.querySelector(".main-pane");
      const leadingControls = host.querySelector(".main-titlebar-left");
      for (const collapsed of [true, false]) {
        host.classList.toggle("sidebar-collapsed", collapsed);
        // In the expanded shell the sidebar owns the first 240px and the
        // collapsed titlebar actions are absent. The viewport toggle is fixed.
        pane.style.marginLeft = collapsed ? "0" : "240px";
        leadingControls.style.display = collapsed ? "" : "none";
        await settle();
        const right = host.querySelector(".plugin-page-header").getBoundingClientRect().right;
        result.closeAndToggle.push({
          platform,
          collapsed,
          headerClearsToggle: right <= toggle.getBoundingClientRect().left,
          closeHitTest: hitTest(close),
          toggleHitTest: hitTest(toggle),
        });
      }
      host.classList.add("sidebar-collapsed");
      pane.style.marginLeft = "0";
      leadingControls.style.display = "";
    }
    const toggle = host.querySelector(".app-work-panel-toggle");
    const rect = toggle.getBoundingClientRect();
    document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.closest("button")?.click();
    result.toggleStillWorks = toggleClicks === 1;
    const expand = host.querySelector('[data-nav="toggle-sidebar"]');
    expand?.click();
    result.expand = !host.classList.contains("sidebar-collapsed");
    host.classList.add("sidebar-collapsed");
    // Closing uses the production history action, not a new conversation.
    const close = host.querySelector(".plugin-page-close");
    useAppStore.setState({ page: "pluginView", navStack: [{ page: "chat" }, { page: "pluginView", pluginViewRef: REF }], navIndex: 1 });
    const closeRect = close.getBoundingClientRect();
    flushSync(() => document.elementFromPoint(closeRect.x + closeRect.width / 2, closeRect.y + closeRect.height / 2)?.closest("button")?.click());
    result.closeBack = useAppStore.getState().page === "chat" && useAppStore.getState().navIndex === 0;
    useAppStore.setState({ page: "pluginView", pluginViewRef: REF, navStack: [{ page: "pluginView", pluginViewRef: REF }], navIndex: 0 });
    flushSync(() => close?.click());
    result.closeFallback = useAppStore.getState().page === "chat";


    useAppStore.setState({ pluginViews: [] });
    render(REF);
    await settle();
    result.unavailable = host.textContent.includes("This plugin page is no longer available.");
    result.detachedWhenGone = visibility.at(-1) === false;
    return result;
  } finally {
    rootNode.unmount();
    host.remove();
  }
};
`;

test("a sidebar plugin page retries a failed load and steps aside for host overlays", {
  timeout: 90_000,
  skip:
    process.platform === "linux" && !process.env.DISPLAY
      ? "Isolated Electron UI test requires a display"
      : false,
}, async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.plugin-page-ui-"));
  try {
    await build({
      stdin: {
        contents: fixtureSource,
        resolveDir: join(root, "scripts", "e2e"),
        sourcefile: join(root, "scripts", "e2e", "plugin-page.jsx"),
        loader: "tsx",
      },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      loader: { ".css": "empty" },
      define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
      alias: {
        "@pi-desktop/shared": join(root, "packages/shared/src/index.ts"),
        "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
      plugins: [{
        name: "local-url-assets",
        setup(builder) {
          builder.onResolve({ filter: /\?url$/ }, ({ path, resolveDir }) => ({ path: join(resolveDir, path.slice(0, -4)), namespace: "local-url-asset" }));
          builder.onLoad({ filter: /.*/, namespace: "local-url-asset" }, async ({ path }) => ({ contents: await readFile(path), loader: "file" }));
        },
      }],
    });
    for (const file of ["tokens.css", "base.css", "chat-shell.css", "chrome.css", "plugin-pages.css"]) {
      await writeFile(join(temp, file), await readFile(join(root, "apps/desktop/src/styles", file)));
    }
    await writeFile(
      join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\' \'unsafe-inline\'"><link rel="stylesheet" href="tokens.css"><link rel="stylesheet" href="base.css"><link rel="stylesheet" href="chat-shell.css"><link rel="stylesheet" href="chrome.css"><link rel="stylesheet" href="plugin-pages.css"><body style="margin:0;--ds-traffic-light-edge:70px"><script type="module" src="renderer.js"></script>',
    );
    await writeFile(
      join(temp, "main.cjs"),
      `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 700,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  win.webContents.on("console-message", (event) => console.error(event.message));
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    const result = await win.webContents.executeJavaScript("window.pluginPageProbe()");
    console.log("PLUGIN_PAGE_PROBE " + JSON.stringify(result));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});
`,
    );

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(process.env.PI_TEST_ELECTRON || resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      clearTimeout(timer);
    }
    assert.equal(code, 0, output.slice(-6000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("PLUGIN_PAGE_PROBE "));
    assert(line, output.slice(-6000));
    assert.deepEqual(JSON.parse(line.slice("PLUGIN_PAGE_PROBE ".length)), {
      header: ["Board", "Acme Tools"],
      region: "Board",
      failedText: true,
      retryOffered: true,
      detachedWhileFailed: true,
      firstOpen: { pluginId: "acme.tools", viewId: "board" },
      opensAfterRetry: 2,
      surfaceAfterRetry: true,
      attachedAfterRetry: true,
      detachedForSettings: true,
      reattachedAfterSettings: true,
      revealLocationOpen: { location: "docs/spec.md", hasRequestId: true, hasTabId: false },
      plainEntryLocation: null,
      chrome: ["darwin", "win32", "linux"].map((platform) => ({
        platform, clearsActions: true, controlsHitTest: true, clearsWindowControls: true, closeOffered: true,
      })),
      closeAndToggle: ["darwin", "win32", "linux"].flatMap((platform) =>
        [true, false].map((collapsed) => ({
          platform, collapsed, headerClearsToggle: true, closeHitTest: true, toggleHitTest: true,
        }))),
      toggleStillWorks: true,
      expand: true,
      closeBack: true,
      closeFallback: true,
      unavailable: true,
      detachedWhenGone: true,
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
