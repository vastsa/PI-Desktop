import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { register, registerHooks } from "node:module";
import test from "node:test";

// Electron is the external boundary; the production BrowserPane decides which
// window.open requests get a real native child window for login flows.
const electron = `data:text/javascript,${encodeURIComponent(`
  import { EventEmitter } from "node:events";
  export const shell = {
    openExternalCalls: [],
    openExternal(url) { this.openExternalCalls.push(url); return Promise.resolve(); },
  };
  export class BrowserWindow {
    contentView = new View();
    destroyed = false;
    constructor(options) { this.size = [options.width, options.height]; }
    getContentSize() { return this.size; }
    setContentSize(width, height) { this.size = [width, height]; }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; }
  }
  export class View {
    children = [];
    addChildView(view) { this.children.push(view); }
    removeChildView(view) { this.children.splice(this.children.indexOf(view), 1); }
    setVisible() {}
    setBounds() {}
  }
  export class WebContentsView {
    static instances = [];
    constructor() {
      this.bounds = { x: 0, y: 0, width: 0, height: 0 };
      this.webContents = Object.assign(new EventEmitter(), {
        url: "about:blank",
        mainFrame: { processId: 7, routingId: 11 },
        pendingLoads: [],
        windowOpenHandler: null,
        loadURL(url) {
          return new Promise((resolve, reject) => {
            this.pendingLoads.push({ url, resolve, reject });
          });
        },
        getURL() { return this.url; },
        getTitle: () => "fixture",
        isLoading: () => false,
        isDestroyed: () => false,
        close: () => {},
        navigationHistory: { canGoBack: () => false, canGoForward: () => false },
        audioMuted: false,
        setAudioMuted(muted) { this.audioMuted = muted; },
        setWindowOpenHandler(handler) { this.windowOpenHandler = handler; },
        session: { setPermissionRequestHandler: () => {} },
      });
      WebContentsView.instances.push(this);
    }
    getBounds() { return this.bounds; }
    setBounds(bounds) { this.bounds = bounds; }
    setVisible() {}
  }
`)}`;
registerHooks({ resolve(specifier, context, next) {
  return specifier === "electron" ? { url: electron, shortCircuit: true } : next(specifier, context);
} });
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { BrowserPane, WORK_BROWSER_PARTITION } = await import("../electron/main/browser-view.ts");
const { WebContentsView, shell } = await import("electron");

async function loadedPane(onOpenUrl) {
  const pane = new BrowserPane(() => {}, onOpenUrl);
  const request = pane.navigateAndWait("https://fixture.invalid/app");
  const wc = WebContentsView.instances.at(-1).webContents;
  wc.url = "https://fixture.invalid/app";
  wc.pendingLoads.shift().resolve();
  await request;
  return { pane, wc };
}

function popupWindow() {
  const webContents = Object.assign(new EventEmitter(), {
    windowOpenHandler: null,
    setWindowOpenHandler(handler) { this.windowOpenHandler = handler; },
  });
  return { webContents };
}

function openRequest(overrides = {}) {
  return {
    url: "https://www.figma.com/start_google_sso",
    frameName: "figma-sso",
    features: "width=640,height=720",
    disposition: "new-window",
    referrer: { url: "https://www.figma.com/login", policy: "strict-origin-when-cross-origin" },
    ...overrides,
  };
}

test("a login popup opened with window features gets a sandboxed child window in the same browser session", async () => {
  const opened = [];
  const externalCalls = shell.openExternalCalls.length;
  const { pane, wc } = await loadedPane((url) => opened.push(url));
  const response = wc.windowOpenHandler(openRequest());
  assert.deepEqual(response, {
    action: "allow",
    overrideBrowserWindowOptions: {
      autoHideMenuBar: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
        partition: WORK_BROWSER_PARTITION,
      },
    },
  });
  assert.deepEqual(opened, [], "an allowed popup is not also routed to a work-panel tab");
  assert.equal(shell.openExternalCalls.length, externalCalls);
  pane.dispose();
});

test("ordinary new-window links and plain window.open keep the work-panel or external route", async () => {
  const opened = [];
  const { pane, wc } = await loadedPane((url) => opened.push(url));

  const tabLink = wc.windowOpenHandler(openRequest({
    url: "https://example.com/docs", disposition: "foreground-tab", features: "",
  }));
  assert.deepEqual(tabLink, { action: "deny" });
  const plainOpen = wc.windowOpenHandler(openRequest({
    url: "https://example.com/popup", disposition: "foreground-tab", features: "",
  }));
  assert.deepEqual(plainOpen, { action: "deny" });
  assert.deepEqual(opened, ["https://example.com/docs", "https://example.com/popup"]);

  const plainNewWindow = wc.windowOpenHandler(openRequest({
    url: "https://example.com/shift-click", disposition: "new-window", features: "",
  }));
  assert.deepEqual(plainNewWindow, { action: "deny" });
  assert.equal(opened.at(-1), "https://example.com/shift-click");

  const mailto = wc.windowOpenHandler(openRequest({ url: "mailto:help@example.com" }));
  assert.deepEqual(mailto, { action: "deny" });
  assert.equal(opened.at(-1), "mailto:help@example.com");

  for (const url of ["file:///etc/passwd", "javascript:alert(1)", "custom://callback"]) {
    const denied = wc.windowOpenHandler(openRequest({ url }));
    assert.deepEqual(denied, { action: "deny" }, url);
  }
  assert.equal(opened.length, 4, "non-allowlisted schemes are neither opened in-app nor forwarded");
  pane.dispose();
});

test("without a work-panel callback, denied window.open requests still open externally", async () => {
  const start = shell.openExternalCalls.length;
  const { pane, wc } = await loadedPane();
  assert.deepEqual(wc.windowOpenHandler(openRequest({
    url: "https://example.com/docs", disposition: "foreground-tab", features: "",
  })), { action: "deny" });
  assert.deepEqual(shell.openExternalCalls.slice(start), ["https://example.com/docs"]);
  pane.dispose();
});

test("the login popup can navigate between HTTPS pages but cannot leave HTTP(S) or open nested windows", async () => {
  const opened = [];
  const { pane, wc } = await loadedPane((url) => opened.push(url));
  const popup = popupWindow();
  wc.emit("did-create-window", popup);

  const preventions = [];
  const navigate = (eventName, url) => {
    let prevented = false;
    popup.webContents.emit(eventName, { preventDefault() { prevented = true; } }, url);
    preventions.push([eventName, url, prevented]);
  };
  for (const eventName of ["will-navigate", "will-redirect"]) {
    navigate(eventName, "https://accounts.google.com/o/oauth2/v2/auth");
    navigate(eventName, "https://www.figma.com/finish_google_sso");
    navigate(eventName, "file:///etc/passwd");
    navigate(eventName, "javascript:alert(1)");
    navigate(eventName, "figma://callback");
  }
  assert.deepEqual(preventions, [
    ["will-navigate", "https://accounts.google.com/o/oauth2/v2/auth", false],
    ["will-navigate", "https://www.figma.com/finish_google_sso", false],
    ["will-navigate", "file:///etc/passwd", true],
    ["will-navigate", "javascript:alert(1)", true],
    ["will-navigate", "figma://callback", true],
    ["will-redirect", "https://accounts.google.com/o/oauth2/v2/auth", false],
    ["will-redirect", "https://www.figma.com/finish_google_sso", false],
    ["will-redirect", "file:///etc/passwd", true],
    ["will-redirect", "javascript:alert(1)", true],
    ["will-redirect", "figma://callback", true],
  ]);

  const nested = popup.webContents.windowOpenHandler(openRequest({ url: "https://example.com/next" }));
  assert.deepEqual(nested, { action: "deny" });
  assert.deepEqual(opened, ["https://example.com/next"]);
  pane.dispose();
});
