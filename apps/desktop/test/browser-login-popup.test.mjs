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
  export class BrowserWindow extends EventEmitter {
    static instances = [];
    contentView = new View();
    destroyed = false;
    visible = false;
    constructor(options = {}) {
      super();
      this.options = options;
      this.size = [options.width ?? 1024, options.height ?? 768];
      this.visible = options.show === true;
      this.webContents = Object.assign(new EventEmitter(), {
        windowOpenHandler: null,
        setWindowOpenHandler(handler) { this.windowOpenHandler = handler; },
      });
      BrowserWindow.instances.push(this);
    }
    getContentSize() { return this.size; }
    setContentSize(width, height) { this.size = [width, height]; }
    isDestroyed() { return this.destroyed; }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      this.emit("closed");
    }
    show() { if (!this.destroyed) this.visible = true; }
    hide() { if (!this.destroyed) this.visible = false; }
    isVisible() { return this.visible && !this.destroyed; }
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
const { BrowserWindow, WebContentsView, shell } = await import("electron");

async function loadedPane(onOpenUrl, { presented = true } = {}) {
  const pane = new BrowserPane(() => {}, onOpenUrl);
  const window = new BrowserWindow({ show: presented });
  pane.setWindow(window);
  pane.setVisible(presented);
  const request = pane.navigateAndWait("https://fixture.invalid/app");
  const wc = WebContentsView.instances.at(-1).webContents;
  wc.url = "https://fixture.invalid/app";
  wc.pendingLoads.shift().resolve();
  await request;
  return { pane, wc, window };
}

function popupWindow() {
  return new BrowserWindow({ show: false });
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

function trustedInput(wc, type = "mouseDown") {
  wc.emit("input-event", {}, { type });
}

function openPresentedPopup(pane, wc) {
  trustedInput(wc);
  const popup = popupWindow();
  wc.emit("did-create-window", popup);
  return popup;
}

test("a login popup opened with window features gets a hidden sandboxed child window parented to the pane window", async () => {
  const opened = [];
  const externalCalls = shell.openExternalCalls.length;
  const { pane, wc, window } = await loadedPane((url) => opened.push(url));
  trustedInput(wc);
  const response = wc.windowOpenHandler(openRequest());
  assert.deepEqual(response, {
    action: "allow",
    overrideBrowserWindowOptions: {
      show: false,
      autoHideMenuBar: true,
      parent: window,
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

test("a hidden pane, a detached window, or a second popup never admits a window", async () => {
  const opened = [];
  const { pane, wc } = await loadedPane((url) => opened.push(url), { presented: false });
  trustedInput(wc);
  assert.deepEqual(wc.windowOpenHandler(openRequest()), { action: "deny" });
  assert.deepEqual(opened, ["https://www.figma.com/start_google_sso"]);

  pane.setVisible(true);
  const first = openPresentedPopup(pane, wc);
  assert.equal(first.isVisible(), true);
  trustedInput(wc);
  const capped = wc.windowOpenHandler(openRequest({ url: "https://example.com/second" }));
  assert.deepEqual(capped, { action: "deny" });
  assert.equal(opened.at(-1), "https://example.com/second");

  pane.setWindow(null);
  trustedInput(wc);
  assert.deepEqual(wc.windowOpenHandler(openRequest({ url: "https://example.com/no-window" })), { action: "deny" });
  assert.equal(opened.at(-1), "https://example.com/no-window");
  pane.dispose();
});

test("ordinary new-window links and plain window.open keep the work-panel or external route", async () => {
  const opened = [];
  const { pane, wc } = await loadedPane((url) => opened.push(url));
  trustedInput(wc);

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
  trustedInput(wc);
  assert.deepEqual(wc.windowOpenHandler(openRequest({
    url: "https://example.com/docs", disposition: "foreground-tab", features: "",
  })), { action: "deny" });
  assert.deepEqual(shell.openExternalCalls.slice(start), ["https://example.com/docs"]);
  pane.dispose();
});

test("a created window is destroyed instead of shown when admission conditions no longer hold", async () => {
  const { pane, wc } = await loadedPane(() => {});

  // The pane was hidden between setWindowOpenHandler and did-create-window.
  trustedInput(wc);
  assert.equal(wc.windowOpenHandler(openRequest()).action, "allow");
  pane.setVisible(false);
  const hidden = popupWindow();
  wc.emit("did-create-window", hidden);
  assert.equal(hidden.isDestroyed(), true);
  assert.equal(hidden.visible, false);

  pane.setVisible(true);

  // The admission input was consumed by an earlier popup; the cap also holds.
  const first = openPresentedPopup(pane, wc);
  const raced = popupWindow();
  wc.emit("did-create-window", raced);
  assert.equal(raced.isDestroyed(), true);
  assert.equal(raced.visible, false);
  assert.equal(first.isDestroyed(), false);
  pane.dispose();
});

test("a popup is admitted only by fresh trusted browser input and each input admits one popup", async () => {
  const { pane, wc } = await loadedPane();
  assert.deepEqual(wc.windowOpenHandler(openRequest()), { action: "deny" }, "no input yet");

  for (const type of ["mouseMove", "mouseWheel", "undefined"]) {
    trustedInput(wc, type);
    assert.deepEqual(wc.windowOpenHandler(openRequest()), { action: "deny" }, type);
  }

  const popup = openPresentedPopup(pane, wc);
  assert.equal(popup.isVisible(), true);
  assert.equal(popup.options.show, false, "the window starts hidden and is shown on admission");
  popup.destroy();

  assert.deepEqual(
    wc.windowOpenHandler(openRequest({ url: "https://example.com/again" })),
    { action: "deny" },
    "the activation that opened a popup is consumed",
  );

  trustedInput(wc, "keyDown");
  wc.emit("did-navigate", {}, "https://fixture.invalid/next");
  assert.deepEqual(
    wc.windowOpenHandler(openRequest({ url: "https://example.com/new-page" })),
    { action: "deny" },
    "a new document does not inherit the old document's input",
  );

  const realNow = Date.now;
  try {
    trustedInput(wc, "keyDown");
    Date.now = () => realNow() + 6_000;
    assert.deepEqual(
      wc.windowOpenHandler(openRequest({ url: "https://example.com/stale" })),
      { action: "deny" },
      "stale input cannot open a popup",
    );
  } finally {
    Date.now = realNow;
  }
  pane.dispose();
});

test("popups follow pane visibility, close on navigation and dispose, and release the slot when closed", async () => {
  const { pane, wc } = await loadedPane();
  const popup = openPresentedPopup(pane, wc);
  assert.equal(popup.isVisible(), true);

  pane.setVisible(false);
  assert.equal(popup.isVisible(), false);
  assert.equal(popup.isDestroyed(), false);
  pane.setVisible(true);
  assert.equal(popup.isVisible(), true);

  wc.emit("did-navigate", {}, "https://fixture.invalid/other");
  assert.equal(popup.isDestroyed(), true);

  const replacement = openPresentedPopup(pane, wc);
  assert.equal(replacement.isVisible(), true);
  replacement.destroy();
  const reopened = openPresentedPopup(pane, wc);
  assert.equal(reopened.isVisible(), true, "closing a popup releases the single-popup slot");
  pane.dispose();
  assert.equal(reopened.isDestroyed(), true);
});

test("the login popup can navigate between HTTPS pages but cannot leave HTTP(S) or open nested windows", async () => {
  const opened = [];
  const { pane, wc } = await loadedPane((url) => opened.push(url));
  const popup = openPresentedPopup(pane, wc);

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
