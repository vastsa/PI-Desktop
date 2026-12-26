import { shell, View, WebContentsView, type BrowserWindow, type BrowserWindowConstructorOptions, type WebContents } from "electron";
import { realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { BrowserAction, BrowserState } from "@pi-desktop/shared";
import { isAllowedHttpUrl, parseAllowedExternalUrl } from "./safe-open-external";
import { BrowserBackingHost } from "./browser-backing-host";

/**
 * Work panel embedded preview browser (D100, ADR 0019).
 *
 * A single WebContentsView owned by the main process, clipped by a native
 * presentation View positioned from renderer-measured bounds. The renderer is the
 * visibility authority: it hides the view whenever the browser tab is not
 * the active panel surface or a blocking overlay opens (the view always
 * composites above renderer content).
 *
 * Besides http(s) URLs, the pane renders existing local HTML files with live
 * reload: the loaded file's directory is watched so edits to the page or its
 * sibling assets refresh the preview.
 */

/** Shared with the user-triggered Chrome cookie import, which fills this jar. */
export const WORK_BROWSER_PARTITION = "persist:work-browser";
const PARTITION = WORK_BROWSER_PARTITION;
const LIVE_RELOAD_DEBOUNCE_MS = 250;
const MAX_OPEN_POPUPS = 1;
/** Chromium's transient user activation lifespan. */
const POPUP_ACTIVATION_MS = 5_000;
// Browser input events that count as page user activation. The main process
// observes them on the WebContents input pipeline before the page handles
// them; page scripts cannot emit them, synthetic DOM clicks do not reach them,
// and input inside child frames counts too. Press and release types are both
// listed as a deliberate over-approximation within the activation window.
const POPUP_ACTIVATION_INPUTS = new Set([
  "mouseDown", "mouseUp", "keyDown", "rawKeyDown", "touchStart", "touchEnd", "pointerDown", "pointerUp",
]);

export function normalizeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  // A dotted hostname or localhost followed by a numeric port is an HTTP
  // address, not a custom scheme. Keep other schemes subject to the allowlist.
  const hasHostPort =
    /^(?:localhost|(?:[a-zA-Z0-9-]+\.)+[a-zA-Z0-9-]+):\d+(?:[/?#]|$)/i.test(trimmed);
  const withScheme = hasScheme && !hasHostPort
    ? trimmed
    : `http://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

function rootBoundary(root: string): string {
  return root.endsWith(sep) ? root : root + sep;
}

function isWithinRoot(path: string, root: string): boolean {
  try {
    const realRoot = realpathSync(resolve(root));
    const realPath = realpathSync(resolve(path));
    return realPath === realRoot || realPath.startsWith(rootBoundary(realRoot));
  } catch {
    const resolvedRoot = resolve(root);
    const resolvedPath = resolve(path);
    return resolvedPath === resolvedRoot || resolvedPath.startsWith(rootBoundary(resolvedRoot));
  }
}

function resolveExistingFile(candidate: string): string | null {
  try {
    const real = realpathSync(resolve(candidate));
    return statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

function fileUrlToLocalPath(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "file:" || (url.hostname && url.hostname !== "localhost")) return null;
    return fileURLToPath(url);
  } catch {
    return null;
  }
}

/**
 * Resolve a BrowserPreview input to a previewable file inside the workspace.
 * It accepts a file:// URL, absolute path, or workspace-relative path. This
 * stays workspace-scoped for the Agent BrowserPreview tool and sidecar.
 */
export function resolveLocalFile(raw: string, root: string | null): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !root) return null;
  let candidate: string | null = null;
  if (/^file:/i.test(trimmed)) {
    try {
      candidate = fileURLToPath(trimmed);
    } catch {
      return null;
    }
  } else if (isAbsolute(trimmed)) {
    candidate = trimmed;
  } else if (/^\.{1,2}\//.test(trimmed) || /\.[a-zA-Z0-9]+$/.test(trimmed)) {
    candidate = resolve(root, trimmed);
  }
  if (!candidate) return null;
  if (!isWithinRoot(candidate, root)) return null;
  const real = resolveExistingFile(candidate);
  return real && isWithinRoot(real, root) ? real : null;
}

/**
 * Resolve a file requested by the embedded browser. Explicit file URLs and
 * absolute paths may target any existing local file; relative inputs remain
 * rooted in the current workspace. BrowserPreview uses resolveLocalFile.
 */
function resolveBrowserLocalFile(raw: string, root: string | null): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^file:/i.test(trimmed)) {
    const candidate = fileUrlToLocalPath(trimmed);
    return candidate ? resolveExistingFile(candidate) : null;
  }
  if (isAbsolute(trimmed)) return resolveExistingFile(trimmed);
  return resolveLocalFile(trimmed, root);
}

export class BrowserPane {
  private static readonly sharedBackingHost = new BrowserBackingHost();
  private view: WebContentsView | null = null;
  private surface: View | null = null;
  private window: BrowserWindow | null = null;
  private attachedWindow: BrowserWindow | null = null;
  private visible = false;
  private bounds = { x: 0, y: 0, width: 0, height: 0 };
  private viewportPinned = false;
  private operationTail: Promise<void> = Promise.resolve();
  private onState: (state: BrowserState) => void;
  private fileRoot: string | null = null;
  private watcher: FSWatcher | null = null;
  private watchedDir: string | null = null;
  private reloadTimer: NodeJS.Timeout | null = null;
  private navigationEpoch = 0;
  private stateEventsEpoch: number | null = null;
  private stateUrl: string | null = null;
  private nativeNavigationPending = false;
  private pendingTarget: string | null = null;
  private loadError: { url: string; message: string } | null = null;
  private cancelPending: (() => void) | null = null;
  /** User-owned tab mute; survives guest recreation, never persisted. */
  private audioMuted = false;
  private audible = false;
  /** Login popups owned by this pane. */
  private readonly popups = new Set<BrowserWindow>();
  /** Main-process time of the last trusted page input that can activate user gestures. */
  private trustedInputAt = 0;

  private readonly onOpenUrl?: (url: string) => void;
  private readonly backingHost: BrowserBackingHost;

  constructor(
    onState: (state: BrowserState) => void,
    onOpenUrl?: (url: string) => void,
    backingHost = BrowserPane.sharedBackingHost,
  ) {
    this.onState = onState;
    this.onOpenUrl = onOpenUrl;
    this.backingHost = backingHost;
  }

  setWindow(window: BrowserWindow | null): void {
    if (this.window === window) return;
    this.closePopups();
    this.detach();
    this.window = window;
  }

  getState(): BrowserState | null {
    const wc = this.view?.webContents;
    if (!wc || wc.isDestroyed()) {
      return this.loadError ? {
        url: this.loadError.url,
        title: "",
        isLoading: false,
        loadError: this.loadError.message,
        canGoBack: false,
        canGoForward: false,
      } : null;
    }
    return {
      url: this.loadError?.url ?? this.pendingTarget ?? wc.getURL(),
      title: wc.getTitle(),
      isLoading: !this.loadError && (this.pendingTarget !== null || wc.isLoading()),
      ...(this.loadError ? { loadError: this.loadError.message } : {}),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      audioMuted: this.audioMuted,
      audible: this.audible,
    };
  }

  getWebContents() {
    const wc = this.view?.webContents;
    if (!wc || wc.isDestroyed()) return null;
    return wc;
  }

  /** Captures and pointer input share one page-local viewport owner. */
  captureScreenshot<T>(capture: (wc: WebContents) => Promise<T>): Promise<T> {
    return this.withStableViewport(capture);
  }

  withStableViewport<T>(operation: (wc: WebContents) => Promise<T>): Promise<T> {
    // Pin identity before queueing; a replacement cannot receive old work.
    const wc = this.getWebContents();
    const task = this.operationTail.then(async () => {
      if (!wc || wc.isDestroyed() || this.getWebContents() !== wc) {
        throw Object.assign(new Error("browser guest is not available"), { code: "UNAVAILABLE" });
      }
      const throttled = wc.getBackgroundThrottling();
      this.viewportPinned = true;
      wc.setBackgroundThrottling(false);
      try {
        return await operation(wc);
      } finally {
        this.viewportPinned = false;
        if (!wc.isDestroyed()) wc.setBackgroundThrottling(throttled);
        this.applyBounds();
      }
    });
    // The caller still receives capture errors; a failure must not block the
    // next independent capture.
    this.operationTail = task.then(() => undefined, () => undefined);
    return task;
  }

  /**
   * Stop native WebContents events from publishing state for the document
   * that belonged to the previous session. The next completed managed
   * navigation establishes a new event scope.
   */
  invalidateNavigation(): void {
    this.cancelPending?.();
    this.cancelPending = null;
    this.pendingTarget = null;
    this.loadError = null;
    this.navigationEpoch += 1;
    this.stateEventsEpoch = null;
    this.stateUrl = null;
    this.nativeNavigationPending = false;
  }

  navigate(raw: string, fileRoot: string | null = null): BrowserState | null {
    void this.navigateAndWait(raw, fileRoot);
    return this.getState();
  }

  async navigateAndWait(
    raw: string,
    fileRoot: string | null = null,
    timeoutMs = 15_000,
  ): Promise<BrowserState | null> {
    if (fileRoot) this.fileRoot = fileRoot;
    const localPath = resolveBrowserLocalFile(raw, this.fileRoot);
    const trimmed = raw.trim();
    const localInput = /^file:/i.test(trimmed) || isAbsolute(trimmed) || /^\.{1,2}\//.test(trimmed);
    const target = localPath
      ? pathToFileURL(localPath).toString()
      : localInput ? null : normalizeUrl(raw);
    if (!target) {
      this.beginManagedNavigation();
      this.loadError = { url: raw, message: localInput ? "LOCAL_FILE_NOT_ALLOWED" : "INVALID_URL" };
      const state = this.getState();
      if (state) this.onState(state);
      return null;
    }
    const epoch = this.beginManagedNavigation();
    this.pendingTarget = target;
    this.loadError = null;
    if (localPath) this.watchDirForReload(dirname(localPath));
    else this.clearLiveReload();
    const view = this.ensureView();
    const wc = view.webContents;
    const loading = this.getState();
    if (loading) this.onState(loading);
    if (this.visible) this.attach();
    return new Promise<BrowserState | null>((resolve) => {
      let settled = false;
      let started = false;
      const destinations = new Set([target]);
      const finish = (committed: boolean, error?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        wc.removeListener("did-start-navigation", onStart);
        wc.removeListener("did-navigate", onCommit);
        wc.removeListener("did-redirect-navigation", onRedirect);
        wc.removeListener("did-fail-load", onFailure);
        if (epoch !== this.navigationEpoch) { resolve(null); return; }
        this.cancelPending = null;
        this.pendingTarget = null;
        if (error) this.loadError = { url: target, message: error };
        const state = this.getState();
        if (committed && state) this.enableStateEvents(epoch, state.url);
        if (error && state) this.onState(state);
        resolve(committed ? state : null);
      };
      const onStart = (_event: unknown, url: string, inPlace: boolean, mainFrame: boolean) => {
        if (mainFrame && !inPlace && url === target) started = true;
      };
      const onRedirect = (_event: unknown, url: string, inPlace: boolean, mainFrame: boolean) => {
        if (started && mainFrame && !inPlace && epoch === this.navigationEpoch) destinations.add(url);
      };
      const onFailure = (_event: unknown, code: number, description: string, url: string, mainFrame: boolean) => {
        if (mainFrame !== false && code !== -3 && destinations.has(url)) finish(false, description);
      };
      const onCommit = (_event: unknown, url: string) => {
        // A current main-frame commit is ready to display even if images or
        // subframes are still loading. Old-session events cannot satisfy it.
        if (started && epoch === this.navigationEpoch && destinations.has(url) && url === wc.getURL()) finish(true);
      };
      const timer = setTimeout(() => finish(false, "ERR_TIMED_OUT"), Math.max(1, timeoutMs));
      this.cancelPending = () => finish(false);
      wc.on("did-start-navigation", onStart);
      wc.on("did-navigate", onCommit);
      wc.on("did-redirect-navigation", onRedirect);
      wc.on("did-fail-load", onFailure);
      void wc.loadURL(target).then(
        () => { if (destinations.has(wc.getURL())) finish(true); },
        (error: unknown) => finish(false, error instanceof Error ? error.message : String(error)),
      );
    });
  }

  action(action: BrowserAction): void {
    const wc = this.view?.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (action === "stop" && this.pendingTarget) {
      const url = this.pendingTarget;
      this.cancelPending?.();
      this.loadError = { url, message: "ERR_ABORTED" };
      wc.stop();
      const state = this.getState();
      if (state) this.onState(state);
      return;
    }
    if (action === "back" && wc.navigationHistory.canGoBack()) {
      this.nativeNavigationPending = this.hasCurrentStateEventScope();
      wc.navigationHistory.goBack();
    } else if (action === "forward" && wc.navigationHistory.canGoForward()) {
      this.nativeNavigationPending = this.hasCurrentStateEventScope();
      wc.navigationHistory.goForward();
    } else if (action === "reload") {
      this.nativeNavigationPending = this.hasCurrentStateEventScope();
      wc.reload();
    } else if (action === "stop") {
      wc.stop();
    }
  }

  setAudioMuted(muted: boolean): boolean {
    const wc = this.getWebContents();
    if (!wc) return false;
    if (this.audioMuted !== muted) {
      this.audioMuted = muted;
      wc.setAudioMuted(muted);
      const state = this.getState();
      if (state) this.onState(state);
    }
    return true;
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    const safe = {
      x: Math.max(0, Math.round(Number(bounds.x) || 0)),
      y: Math.max(0, Math.round(Number(bounds.y) || 0)),
      width: Math.max(0, Math.round(Number(bounds.width) || 0)),
      height: Math.max(0, Math.round(Number(bounds.height) || 0)),
    };
    this.bounds = safe;
    this.applyBounds();
  }

  private applyBounds(): void {
    // Move and clip the presentation surface immediately, even while Chromium
    // pins its capture-time viewport. A pending screenshot must not leave the
    // guest over the conversation when the window or work panel moves.
    if (this.visible) this.surface?.setBounds(this.bounds);
    if (this.view && this.visible && !this.viewportPinned && this.getWebContents()) {
      this.view.setBounds({ x: 0, y: 0, width: this.bounds.width, height: this.bounds.height });
    }
  }

  isVisible(): boolean {
    return this.visible;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (visible) this.showPopups();
    else this.hidePopups();
    if (!this.view) return;
    if (visible) this.attach();
    else this.park();
  }

  openExternal(): void {
    const url = this.getWebContents()?.getURL();
    if (!url) return;
    const allowed = parseAllowedExternalUrl(url);
    if (allowed) {
      void shell.openExternal(allowed);
      return;
    }
    if (this.isAllowedFileUrl(url)) {
      try {
        void shell.openPath(fileURLToPath(url));
      } catch {
        // Invalid file URL — leave the preview in place.
      }
    }
  }

  dispose(): void {
    this.invalidateNavigation();
    this.clearLiveReload();
    this.closePopups();
    this.detach();
    if (this.view) {
      const wc = this.getWebContents();
      this.surface?.removeChildView(this.view);
      this.view = null;
      this.surface = null;
      wc?.close();
    }
  }

  private attach(): void {
    if (!this.window || this.window.isDestroyed() || !this.surface) return;
    if (this.attachedWindow !== this.window) this.detach();
    const children = this.window.contentView.children;
    // Keep the guest above its plugin chrome, but confined to the measured hole.
    if (children.includes(this.surface) && children[children.length - 1] !== this.surface) {
      this.window.contentView.removeChildView(this.surface);
    }
    if (!this.window.contentView.children.includes(this.surface)) this.window.contentView.addChildView(this.surface);
    this.attachedWindow = this.window;
    this.surface.setVisible(true);
    this.view?.setVisible(true);
    this.showPopups();
    this.applyBounds();
  }

  /** A hidden native host keeps Chromium input/capture independent of the UI. */
  private park(): void {
    if (!this.surface || !this.view || !this.getWebContents()) return;
    if (this.attachedWindow && this.attachedWindow !== this.window && !this.attachedWindow.isDestroyed()) return;
    this.detach();
    const bounds = this.view.getBounds();
    const size = { width: bounds.width || 1024, height: bounds.height || 768 };
    if (!bounds.width || !bounds.height) this.view.setBounds({ x: 0, y: 0, ...size });
    this.surface.setBounds({ x: 0, y: 0, ...size });
    this.surface.setVisible(true);
    this.view.setVisible(true);
    this.attachedWindow = this.backingHost.attach(this.surface, size);
  }

  private detach(): void {
    if (!this.surface) return;
    const owner = this.attachedWindow;
    if (owner && !owner.isDestroyed() && owner.contentView.children.includes(this.surface)) {
      owner.contentView.removeChildView(this.surface);
    }
    this.attachedWindow = null;
    this.backingHost.detach(this.surface);
  }

  /** Watch the previewed file's directory so page + asset edits re-render. */
  private watchDirForReload(dir: string): void {
    if (this.watcher && this.watchedDir === dir) return;
    this.clearLiveReload();
    try {
      this.watcher = watch(dir, { persistent: false }, () => this.scheduleReload());
      this.watchedDir = dir;
    } catch {
      this.watcher = null;
      this.watchedDir = null;
    }
  }

  private scheduleReload(): void {
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = null;
      const wc = this.view?.webContents;
      if (wc && !wc.isDestroyed() && wc.getURL().startsWith("file:")) {
        wc.reloadIgnoringCache();
      }
    }, LIVE_RELOAD_DEBOUNCE_MS);
  }

  private clearLiveReload(): void {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
    this.watcher?.close();
    this.watcher = null;
    this.watchedDir = null;
  }

  private isAllowedFileUrl(url: string): boolean {
    const localPath = resolveBrowserLocalFile(url, this.fileRoot);
    if (!localPath) return false;
    if (this.fileRoot && isWithinRoot(localPath, this.fileRoot)) return true;
    // Preserve workspace-file links from web pages, but only let a local
    // document navigate to files outside that workspace.
    return this.view?.webContents.getURL().startsWith("file:") === true;
  }

  private ensureView(): WebContentsView {
    if (this.view && this.getWebContents()) return this.view;
    this.detach();
    if (this.view) this.surface?.removeChildView(this.view);
    const view = new WebContentsView({
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: true,
        partition: PARTITION,
      },
    });
    const surface = new View();
    surface.addChildView(view);
    surface.setVisible(this.visible);
    surface.setBounds(this.bounds);
    this.surface = surface;
    const wc = view.webContents;
    const routeWindowOpen = (url: string) => {
      const allowed = parseAllowedExternalUrl(url);
      if (allowed) {
        if (this.onOpenUrl) this.onOpenUrl(allowed);
        else void shell.openExternal(allowed);
      }
      return { action: "deny" as const };
    };
    wc.setWindowOpenHandler(({ url, disposition, features }) => {
      // A page-managed popup (for example an SSO window opened with window
      // features) needs a real child window so window.open() returns a handle
      // the page can observe and close. Links and plain window.open() calls
      // keep opening in a work-panel tab or the system browser. Window
      // features only shape the popup; admission requires the presented pane
      // and a fresh trusted user activation before the window is shown.
      if (
        disposition === "new-window" && features.trim() && isAllowedHttpUrl(url) &&
        this.presented() && this.popups.size < MAX_OPEN_POPUPS && this.hasFreshTrustedInput()
      ) {
        return { action: "allow", overrideBrowserWindowOptions: this.popupWindowOptions() };
      }
      return routeWindowOpen(url);
    });
    wc.on("input-event", (_event, inputEvent) => {
      if (POPUP_ACTIVATION_INPUTS.has(inputEvent.type)) this.trustedInputAt = Date.now();
    });
    wc.on("did-create-window", (popup) => this.adoptPopupWindow(popup, wc, routeWindowOpen));
    wc.on("did-navigate", () => {
      this.trustedInputAt = 0;
      this.closePopups();
    });
    wc.once("destroyed", () => this.closePopups());
    wc.session.setPermissionRequestHandler((_wc, _permission, callback) => {
      callback(false);
    });
    wc.on("will-navigate", (event, url) => {
      if (isAllowedHttpUrl(url)) {
        this.nativeNavigationPending = this.hasCurrentStateEventScope();
        return;
      }
      // Keep web pages inside the existing workspace-file allowance. A local
      // file page may follow links to any other existing local file.
      if (/^file:/i.test(url) && this.isAllowedFileUrl(url)) {
        this.nativeNavigationPending = this.hasCurrentStateEventScope();
        return;
      }
      event.preventDefault();
    });
    wc.on("did-navigate", (_event, url) => {
      if (!this.acceptNativeNavigation(url)) return;
      if (!/^file:/i.test(url)) return;
      try {
        this.watchDirForReload(dirname(fileURLToPath(url)));
      } catch {
        // Non-path file URL — keep the previous watcher.
      }
    });
    const push = () => {
      if (!this.hasCurrentStateEventScope()) return;
      const url = wc.getURL();
      if (this.stateUrl !== url) return;
      const state = this.getState();
      if (state) this.onState(state);
    };
    wc.on("did-start-loading", push);
    wc.on("did-stop-loading", push);
    wc.on("did-navigate", (_event, url) => {
      if (this.acceptNativeNavigation(url)) push();
    });
    wc.on("did-navigate-in-page", (_event, url, isMainFrame, processId, routingId) => {
      // Same-document navigation has no will-navigate event. Accept only the
      // active main frame's current URL, without reopening invalidated sessions.
      if (
        !isMainFrame ||
        !this.hasCurrentStateEventScope() ||
        url !== wc.getURL() ||
        processId !== wc.mainFrame.processId ||
        routingId !== wc.mainFrame.routingId
      ) return;
      this.enableStateEvents(this.navigationEpoch, url);
      push();
    });
    wc.on("page-title-updated", push);
    wc.on(
      "did-fail-load",
      (_event, _errorCode, _errorDescription, validatedUrl, isMainFrame) => {
        // Replacing a still-loading document aborts its old request. That
        // event must not consume the pending navigation to the new document.
        if (isMainFrame === false || _errorCode === -3) return;
        if (this.acceptNativeNavigation(validatedUrl)) push();
      },
    );
    // A recreated guest inherits the tab's mute choice; audibility restarts.
    this.audible = false;
    if (this.audioMuted) wc.setAudioMuted(true);
    wc.on("audio-state-changed", (event) => {
      this.audible = event.audible;
      if (!this.hasCurrentStateEventScope()) return;
      const state = this.getState();
      if (state) this.onState(state);
    });
    this.view = view;
    if (this.visible) this.attach();
    else this.park();
    return view;
  }

  /**
   * A window.open child keeps the pane's http(s)-only navigation policy and
   * cannot create further in-app windows. It is admitted only with a fresh
   * trusted input in the presented pane, follows the pane's visibility, and is
   * closed with the pane or when the opener navigates away.
   */
  private adoptPopupWindow(
    popup: BrowserWindow,
    opener: WebContents,
    routeWindowOpen: (url: string) => { action: "deny" },
  ): void {
    if (
      !this.presented() || this.view?.webContents !== opener ||
      this.popups.size >= MAX_OPEN_POPUPS || !this.hasFreshTrustedInput()
    ) {
      popup.destroy();
      return;
    }
    const popupWc = popup.webContents;
    const blockUnsafeNavigation = (event: { preventDefault: () => void }, url: string) => {
      if (!isAllowedHttpUrl(url)) event.preventDefault();
    };
    popupWc.on("will-navigate", blockUnsafeNavigation);
    popupWc.on("will-redirect", blockUnsafeNavigation);
    popupWc.setWindowOpenHandler(({ url }) => routeWindowOpen(url));
    this.popups.add(popup);
    this.trustedInputAt = 0;
    popup.once("closed", () => this.popups.delete(popup));
    if (this.presented()) popup.show();
  }

  private hasFreshTrustedInput(): boolean {
    return this.trustedInputAt > 0 && Date.now() - this.trustedInputAt <= POPUP_ACTIVATION_MS;
  }

  private popupWindowOptions(): BrowserWindowConstructorOptions {
    const owner = this.window && !this.window.isDestroyed() ? this.window : null;
    return {
      show: false,
      autoHideMenuBar: true,
      ...(owner ? { parent: owner } : {}),
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
        partition: PARTITION,
      },
    };
  }

  private presented(): boolean {
    return this.visible && this.window !== null && !this.window.isDestroyed();
  }

  private showPopups(): void {
    if (!this.presented()) return;
    for (const popup of this.popups) {
      if (!popup.isDestroyed()) popup.show();
    }
  }

  private hidePopups(): void {
    for (const popup of this.popups) {
      if (!popup.isDestroyed()) popup.hide();
    }
  }

  private closePopups(): void {
    for (const popup of this.popups) {
      if (!popup.isDestroyed()) popup.destroy();
    }
    this.popups.clear();
  }

  private beginManagedNavigation(): number {
    this.cancelPending?.();
    this.cancelPending = null;
    this.closePopups();
    this.pendingTarget = null;
    this.loadError = null;
    const epoch = ++this.navigationEpoch;
    this.stateEventsEpoch = null;
    this.stateUrl = null;
    this.nativeNavigationPending = false;
    return epoch;
  }

  private enableStateEvents(epoch: number, url: string): void {
    if (epoch !== this.navigationEpoch) return;
    this.stateEventsEpoch = epoch;
    this.stateUrl = url;
    this.nativeNavigationPending = false;
  }

  private hasCurrentStateEventScope(): boolean {
    return this.stateEventsEpoch === this.navigationEpoch && this.stateUrl !== null;
  }

  private acceptNativeNavigation(url: string): boolean {
    if (!this.hasCurrentStateEventScope()) return false;
    if (url === this.stateUrl) {
      this.nativeNavigationPending = false;
      return true;
    }
    if (!this.nativeNavigationPending) return false;
    this.stateUrl = url;
    this.nativeNavigationPending = false;
    return true;
  }
}
