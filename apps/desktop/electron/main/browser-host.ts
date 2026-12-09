import type { BrowserWindow, WebContents } from "electron";
import type { BrowserAction, BrowserState } from "@pi-desktop/shared";
import type { BrowserPane } from "./browser-view";
import { BrowserCdp } from "./browser-cdp";
import { pickElement as runElementPick, type ElementPickResult } from "./browser-element-picker";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export const BROWSER_PLUGIN_ID = "pi.browser";
export const BROWSER_VIEW_ID = "browser";
const BROWSER_REVEAL_TIMEOUT_MS = 5_000;
const BROWSER_CDP_TIMEOUT_MS = 30_000;
const DEFAULT_BROWSER_TAB_ID = "plugin:pi.browser/browser";
/**
 * A hidden page that neither the user nor the agent has used for this long
 * gives its guest back and reopens from its URL on next use (#2798).
 */
export const IDLE_BROWSER_PAGE_MS = 30 * 60 * 1000;
const IDLE_BROWSER_SWEEP_MS = 60 * 1000;

export type BrowserRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type BrowserNavigateInput = {
  url?: string;
  path?: string;
};

/**
 * Translate a plugin-page hole into window coordinates and clamp it so the
 * guest cannot cover chat/composer outside the calling plugin view.
 */
export function clampGuestBounds(
  view: BrowserRect,
  hole: BrowserRect,
): BrowserRect | null {
  const x = Math.max(view.x, view.x + hole.x);
  const y = Math.max(view.y, view.y + hole.y);
  const right = Math.min(view.x + view.width, view.x + hole.x + hole.width);
  const bottom = Math.min(view.y + view.height, view.y + hole.y + hole.height);
  const width = Math.floor(right - x);
  const height = Math.floor(bottom - y);
  if (width < 1 || height < 1) return null;
  return {
    x: Math.floor(x),
    y: Math.floor(y),
    width,
    height,
  };
}

/**
 * Convert a chrome page's hole from its own CSS pixels to DIP.
 *
 * A docked view follows the app's Appearance type scale as page zoom
 * (`PluginViewHost`), so a rect the page measured at 125% covers 1.25 DIP per
 * pixel in the window. Without this the guest page would sit in a hole smaller
 * than the one the chrome actually draws from 100% type upward.
 */
export function scaleGuestHole(hole: BrowserRect, scale: unknown): BrowserRect {
  const factor = Number(scale);
  if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return hole;
  return {
    x: hole.x * factor,
    y: hole.y * factor,
    width: hole.width * factor,
    height: hole.height * factor,
  };
}

function asRect(value: unknown): BrowserRect | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const x = Number(record.x);
  const y = Number(record.y);
  const width = Number(record.width);
  const height = Number(record.height);
  if (![x, y, width, height].every((n) => Number.isFinite(n))) return null;
  return { x, y, width, height };
}

export type BrowserHostDeps = {
  createPane: (onState: (state: BrowserState) => void, onOpenUrl: (url: string) => void) => BrowserPane;
  onOpenUrl?: (url: string, sessionId?: string) => void;
  isPluginLoaded: (pluginId: string) => boolean;
  getFileRoots: (sessionId?: string) => Promise<readonly string[]>;
  getScratchDir?: (sessionId?: string) => string | null;
  /** An agent turn is open for the session; its hidden pages stay loaded. */
  isSessionBusy?: (sessionId: string) => boolean;
  now?: () => number;
  onState: (state: BrowserState) => void;
  onPresentationState?: (state: BrowserState) => void;
  onRevealView?: (sessionId: string, tabId?: string, location?: BrowserNavigateInput) => void;
};

type ChromeSurface = {
  pluginId: string;
  viewId: string;
  visible: boolean;
  bounds: BrowserRect;
  /**
   * Page zoom the chrome page is painting at. The page measures its guest hole
   * in its own CSS pixels, so once the host scales that page with the app's
   * type scale one chrome CSS pixel covers `scale` DIP (see `scaleGuestHole`).
   */
  scale?: number;
};

function isBrowserChromeVisible(surface: ChromeSurface | null): boolean {
  return surface?.visible === true &&
    surface.pluginId === BROWSER_PLUGIN_ID && surface.viewId === BROWSER_VIEW_ID;
}

type BrowserRevealWaiter = {
  sessionId: string;
  resolve: () => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
};

type BrowserPage = {
  key: string;
  sessionId: string;
  tabId: string | null;
  pane: BrowserPane;
  cdp: BrowserCdp;
  state: BrowserState | null;
  started: boolean;
  navigationVersion: number;
  navigating: boolean;
  /** Last time the user showed or the agent operated on the page. */
  usedAt: number;
  /** Agent operations in flight; a page is never released under one. */
  operations: number;
  /** The guest was released while idle; `state` keeps its last URL and title. */
  released: boolean;
  restoring: Promise<BrowserState | null> | null;
};

/**
 * Bound any CDP round trip on the guest. A page that opens a native dialog
 * or runs a busy loop never answers `debugger.sendCommand`, and neither the
 * CDP layer nor the RPC timeout table bounds it (#1611) — without this the
 * agent's browser tool call hangs forever. On timeout the whole debugger
 * session is detached as recovery, which also drops previously created
 * snapshot uids; the tool result explains the timeout so the agent can
 * re-snapshot.
 */
function withCdpDeadline<T>(
  page: BrowserPage,
  wc: WebContents,
  run: () => Promise<T>,
  label: string,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      const error = Object.assign(
        new Error(`browser ${label} timed out after ${BROWSER_CDP_TIMEOUT_MS}ms`),
        { code: "TIMEOUT" },
      );
      reject(error);
      try {
        page.cdp.detach(wc);
      } catch {
        // Preserve the timeout result if the guest is already shutting down.
      }
    }, BROWSER_CDP_TIMEOUT_MS);
  });
  return Promise.race([Promise.resolve().then(run), timedOut])
    .finally(() => { if (timeout) clearTimeout(timeout); });
}

function captureScreenshotWithDeadline<T>(
  page: BrowserPage,
  capture: (wc: WebContents) => Promise<T>,
): Promise<T> {
  return page.pane.captureScreenshot((wc) =>
    withCdpDeadline(page, wc, () => capture(wc), "screenshot"),
  );
}

/** Host-owned pages, keyed by conversation and resource tab. */
export class BrowserHost {
  private readonly deps: BrowserHostDeps;
  private readonly pages = new Map<string, BrowserPage>();
  private readonly locations = new Map<string, string>();
  private readonly selectedTabs = new Map<string, string | null>();
  private readonly connectedTabs = new Map<string, string | null>();
  private readonly revealWaiters = new Set<BrowserRevealWaiter>();
  private active: BrowserPage | null = null;
  private window: BrowserWindow | null = null;
  private chrome: ChromeSurface | null = null;
  private hole: BrowserRect | null = null;
  private holePluginId: string | null = null;
  private elementPick: { page: BrowserPage; controller: AbortController; settled: Promise<void> } | null = null;
  private idleSweep: ReturnType<typeof setInterval> | null = null;

  constructor(deps: BrowserHostDeps) { this.deps = deps; }

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  setWindow(window: BrowserWindow | null): void {
    this.window = window;
    if (!window) { this.disposeGuest(); return; }
    for (const page of this.pages.values()) page.pane.setWindow(window);
    this.applyGuest();
  }

  setChromeSurface(surface: ChromeSurface | null): void {
    const wasVisible = isBrowserChromeVisible(this.chrome);
    this.chrome = surface;
    // A page can load before the chrome subscribes or can read the visible state.
    if (!wasVisible && isBrowserChromeVisible(surface)) {
      this.deps.onPresentationState?.(this.currentPresentationState());
    }
    this.applyGuest();
    this.resolveVisibleRevealWaiters();
  }

  async reveal(sessionId?: string): Promise<void> {
    const id = sessionId?.trim();
    if (!id) throw this.unavailableError("Browser reveal requires an active session.");
    if (!this.deps.isPluginLoaded(BROWSER_PLUGIN_ID)) {
      throw this.unavailableError("The Browser plugin is unavailable.");
    }
    if (this.isBrowserVisibleForSession(id)) return;
    const revealView = this.deps.onRevealView;
    if (!revealView) throw this.unavailableError("Browser view cannot be opened by this host.");

    let waiter: BrowserRevealWaiter | undefined;
    const visible = new Promise<void>((resolve, reject) => {
      const entry: BrowserRevealWaiter = {
        sessionId: id,
        resolve,
        reject: (error) => reject(error),
        timeout: setTimeout(() => {
          this.rejectRevealWaiter(
            entry,
            this.unavailableError(
              "Browser view did not become visible for the calling session. Switch to that session and retry.",
            ),
          );
        }, BROWSER_REVEAL_TIMEOUT_MS),
      };
      waiter = entry;
      this.revealWaiters.add(entry);
    });

    try {
      const tabId = this.active?.sessionId === id
        ? this.active.tabId ?? undefined
        : this.selectedTabs.get(id) ?? undefined;
      revealView(id, tabId);
    } catch (error) {
      if (waiter) {
        this.rejectRevealWaiter(
          waiter,
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }
    return visible;
  }

  getContext(): { sessionId?: string; tabId?: string } {
    return this.active ? this.contextFor(this.active) : {};
  }

  private contextFor(page: BrowserPage): { sessionId?: string; tabId?: string } {
    return {
      ...(page.sessionId ? { sessionId: page.sessionId } : {}),
      ...(page.tabId ? { tabId: page.tabId } : {}),
    };
  }

  private isBrowserVisibleForSession(sessionId: string): boolean {
    return isBrowserChromeVisible(this.chrome) &&
      this.active?.sessionId === sessionId;
  }

  private resolveVisibleRevealWaiters(): void {
    for (const waiter of [...this.revealWaiters]) {
      if (!this.isBrowserVisibleForSession(waiter.sessionId)) continue;
      this.revealWaiters.delete(waiter);
      clearTimeout(waiter.timeout);
      waiter.resolve();
    }
  }

  private rejectRevealWaiter(waiter: BrowserRevealWaiter, error: Error): void {
    if (!this.revealWaiters.delete(waiter)) return;
    clearTimeout(waiter.timeout);
    waiter.reject(error);
  }

  private unavailableError(message: string): Error & { code: string } {
    return Object.assign(new Error(message), { code: "UNAVAILABLE" });
  }

  private assertBrowserViewVisible(): void {
    if (isBrowserChromeVisible(this.chrome)) return;
    throw Object.assign(
      new Error("Browser view must be visible before browser operations can run"),
      { code: "UNAVAILABLE" },
    );
  }

  private key(sessionId: string, tabId: string | null): string {
    return JSON.stringify([sessionId, tabId]);
  }

  private pageFor(sessionId: string, tabId: string | null): BrowserPage {
    const key = this.key(sessionId, tabId);
    const existing = this.pages.get(key);
    if (existing) return existing;
    const page: BrowserPage = {
      key, sessionId, tabId, cdp: new BrowserCdp(), state: null,
      started: false, navigationVersion: 0, navigating: false,
      usedAt: this.now(), operations: 0, released: false, restoring: null,
      pane: this.deps.createPane(
        (state) => {
          if (this.pages.get(key) !== page) return;
          page.state = state;
          if (state.url && !page.navigating) this.locations.set(key, state.url);
          this.publishPage(page);
        },
        (url) => {
          if (this.pages.get(key) === page) this.deps.onOpenUrl?.(url, sessionId || undefined);
        },
      ),
    };
    page.pane.setWindow(this.window);
    this.pages.set(key, page);
    return page;
  }

  private publishPage(page: BrowserPage): void {
    const state = this.stateFor(page);
    if (!state) return;
    this.deps.onState(state);
    if (this.active === page) this.deps.onPresentationState?.(state);
  }

  private currentPresentationState(): BrowserState {
    return this.getState() ?? {
      url: "", title: "", isLoading: false, canGoBack: false, canGoForward: false,
      ...this.getContext(),
    };
  }

  private publishCurrent(): void {
    const state = this.currentPresentationState();
    this.deps.onState(state);
    this.deps.onPresentationState?.(state);
  }

  setChromeSession(sessionId: string | undefined, tabId?: string, location?: string): boolean {
    const id = sessionId?.trim() || "";
    const tab = tabId ?? (this.active?.sessionId === id
      ? this.active.tabId : this.selectedTabs.get(id) ?? null);
    const page = this.pageFor(id, tab);
    if (this.active === page) return false;
    this.cancelElementPick();
    if (this.active) {
      this.active.pane.setVisible(false);
      this.active.usedAt = this.now();
    }
    this.active = page;
    page.usedAt = this.now();
    this.selectedTabs.set(id, tab);
    const target = this.locations.get(page.key) ?? location?.trim();
    const navigate = !page.started && !page.navigating;
    if (target && navigate) {
      const released = page.released;
      page.started = false;
      page.state = null;
      this.publishCurrent();
      this.applyGuest();
      void (released ? this.restore(page, target) : this.navigatePage(page, target)).catch((error) => {
        console.warn("Browser tab restore failed", error);
      });
    } else {
      this.publishCurrent();
      this.applyGuest();
    }
    return true;
  }

  setGuestHole(pluginId: string, hole: unknown): BrowserRect | null {
    this.hole = asRect(hole);
    this.holePluginId = pluginId;
    this.applyGuest();
    return this.guestBounds();
  }

  setGuestVisible(pluginId: string, visible: boolean): void {
    if (!visible && this.holePluginId === pluginId) {
      this.cancelElementPick();
      this.active?.pane.setVisible(false);
    } else if (visible) {
      this.applyGuest();
    }
  }

  /** A new preview has its own page even before the renderer mounts its tab. */
  async openTab(input: BrowserNavigateInput, sessionId: string): Promise<{ tabId: string; state: BrowserState | null }> {
    this.assertPluginAvailable();
    const id = sessionId.trim();
    if (!id) throw this.unavailableError("Browser navigation requires a session.");
    const tabId = `plugin:pi.browser/browser:${randomUUID()}`;
    const page = this.pageFor(id, tabId);
    this.selectedTabs.set(id, tabId);
    this.connectedTabs.set(id, tabId);
    const navigation = this.navigatePage(page, String(input.path ?? input.url ?? "").trim());
    this.deps.onRevealView?.(id, tabId, input);
    return { tabId, state: await navigation };
  }

  async navigate(input: BrowserNavigateInput, sessionId?: string, tabId?: string): Promise<BrowserState | null> {
    this.assertPluginAvailable();
    const target = String(input.path ?? input.url ?? "").trim();
    let page: BrowserPage;
    if (sessionId !== undefined) {
      const id = sessionId.trim();
      if (!id) throw this.unavailableError("Browser navigation requires a session.");
      const selected = tabId ?? this.connectedTabs.get(id) ?? this.selectedTabs.get(id) ?? DEFAULT_BROWSER_TAB_ID;
      const key = this.key(id, selected);
      const existing = this.pages.get(key);
      if (tabId !== undefined && !existing) throw this.unavailableError("The Browser tab is closed.");
      page = existing ?? this.pageFor(id, selected);
      if (tabId === undefined) this.connectedTabs.set(id, selected);
      if (!existing) this.selectedTabs.set(id, selected);
      const navigation = target ? this.navigatePage(page, target) : Promise.resolve(this.stateFor(page));
      if (!existing) this.deps.onRevealView?.(id, selected);
      return navigation;
    }
    page = this.operationPage();
    return target ? this.navigatePage(page, target) : this.stateFor(page);
  }

  private async navigatePage(page: BrowserPage, target: string): Promise<BrowserState | null> {
    const version = ++page.navigationVersion;
    page.navigating = true;
    page.released = false;
    page.usedAt = this.now();
    this.locations.set(page.key, target);
    const current = () => this.pages.get(page.key) === page && page.navigationVersion === version;
    let roots: readonly string[];
    try {
      roots = await this.getFileRoots(page.sessionId || undefined);
    } catch (error) {
      if (!current()) return null;
      page.navigating = false;
      page.started = false;
      page.state = { url: target, title: "", isLoading: false, canGoBack: false,
        canGoForward: false, loadError: error instanceof Error ? error.message : String(error) };
      this.publishPage(page);
      if (this.active === page) this.applyGuest();
      return null;
    }
    if (!current()) return null;
    let state: BrowserState | null;
    try {
      state = await page.pane.navigateAndWait(target, roots[0] ?? null);
    } catch (error) {
      if (!current()) return null;
      page.navigating = false;
      page.started = false;
      page.state = { url: target, title: "", isLoading: false, canGoBack: false,
        canGoForward: false, loadError: error instanceof Error ? error.message : String(error) };
      this.publishPage(page);
      if (this.active === page) this.applyGuest();
      return null;
    }
    if (!current()) return null;
    page.navigating = false;
    page.started = state !== null;
    page.usedAt = this.now();
    if (state) this.scheduleIdleSweep();
    page.state = state ?? page.pane.getState();
    this.locations.set(page.key, state?.url || target);
    if (!state && !page.state?.loadError) {
      page.state = { url: target, title: "", isLoading: false,
        canGoBack: false, canGoForward: false, loadError: "INVALID_URL" };
    }
    this.publishPage(page);
    if (this.active === page) this.applyGuest();
    return state ? { ...state, ...this.contextFor(page) } : null;
  }

  private assertPluginAvailable(): void {
    if (!this.deps.isPluginLoaded(BROWSER_PLUGIN_ID)) {
      throw this.unavailableError("The Browser plugin is unavailable.");
    }
  }

  /** Trusted tool session identity never falls back to the visible page. */
  private operationPage(sessionId?: string, tabId?: string): BrowserPage {
    this.assertPluginAvailable();
    if (sessionId !== undefined) {
      const id = sessionId.trim();
      const tab = tabId ?? this.connectedTabs.get(id) ?? this.selectedTabs.get(id);
      const page = id && tab !== undefined ? this.pages.get(this.key(id, tab)) : undefined;
      if (!page) throw this.unavailableError("No Browser page is connected to this session. Navigate or open a preview first.");
      if (tabId === undefined) this.connectedTabs.set(id, page.tabId);
      page.usedAt = this.now();
      return page;
    }
    // Unscoped plugin/UI calls retain their existing visible-page boundary.
    this.assertBrowserViewVisible();
    if (!this.active) throw this.unavailableError("browser guest is not available");
    this.active.usedAt = this.now();
    return this.active;
  }

  /**
   * Reopen a released page at its last URL; concurrent callers share one load.
   * A reopen that fails leaves the page released, so the next call retries it.
   */
  private restore(page: BrowserPage, target = this.locations.get(page.key)): Promise<BrowserState | null> {
    if (!page.restoring && target) {
      const restoring = this.navigatePage(page, target)
        .finally(() => {
          if (page.restoring === restoring) page.restoring = null;
          if (this.pages.get(page.key) === page && !page.started && !page.navigating) page.released = true;
        });
      page.restoring = restoring;
    }
    return page.restoring ?? Promise.resolve(null);
  }

  /** Agent work on one page: a released page reopens first and stays loaded until the call ends. */
  private async withPage<T>(
    sessionId: string | undefined,
    tabId: string | undefined,
    run: (page: BrowserPage) => Promise<T>,
  ): Promise<T> {
    return this.usePage(this.operationPage(sessionId, tabId), run);
  }

  private async usePage<T>(page: BrowserPage, run: (page: BrowserPage) => Promise<T>): Promise<T> {
    page.operations += 1;
    try {
      if (page.released || page.restoring) await this.restore(page);
      if (!page.started) throw this.unavailableError("browser guest is not available");
      return await run(page);
    } finally {
      page.operations -= 1;
      page.usedAt = this.now();
    }
  }

  /**
   * Release hidden pages that neither the user nor the agent has used for
   * IDLE_BROWSER_PAGE_MS. The visible page, a page with agent work in flight,
   * a page of a session whose turn is running, and a loading or audible page
   * count as in use. Released pages keep their tab, URL, and last state.
   */
  releaseIdlePages(): number {
    const now = this.now();
    let released = 0;
    for (const page of this.pages.values()) {
      if (!page.started || page.navigating) continue;
      const state = page.pane.getState();
      if (page === this.active || page.operations > 0 || state?.isLoading || state?.audible ||
        this.deps.isSessionBusy?.(page.sessionId)) {
        page.usedAt = now;
        continue;
      }
      if (now - page.usedAt < IDLE_BROWSER_PAGE_MS) continue;
      page.navigationVersion += 1;
      page.cdp.detach(page.pane.getWebContents() ?? undefined);
      page.pane.dispose();
      page.started = false;
      page.released = true;
      released += 1;
    }
    if (released) console.info(`Browser released ${released} idle hidden page(s)`);
    return released;
  }

  private scheduleIdleSweep(): void {
    if (this.idleSweep) return;
    this.idleSweep = setInterval(() => this.releaseIdlePages(), IDLE_BROWSER_SWEEP_MS);
    this.idleSweep.unref?.();
  }

  private stateFor(page: BrowserPage): BrowserState | null {
    return page.state ? { ...page.state, ...this.contextFor(page) } : null;
  }

  action(action: BrowserAction, sessionId?: string, tabId?: string): void {
    const page = this.operationPage(sessionId, tabId);
    // A released guest has no history to walk; reopening it is the reload.
    if (page.released) void this.restore(page).catch((error) => console.warn("Browser tab restore failed", error));
    else if (page.state) page.pane.action(action);
  }

  setChromeAudioMuted(input?: Record<string, unknown>): { ok: boolean } {
    const { sessionId, tabId, muted } = input ?? {};
    const page = this.active;
    if (!page || !isBrowserChromeVisible(this.chrome) || typeof muted !== "boolean" ||
      page.sessionId !== sessionId || page.tabId !== tabId) return { ok: false };
    return { ok: page.pane.setAudioMuted(muted) };
  }

  getState(): BrowserState | null {
    return this.active ? this.stateFor(this.active) : null;
  }

  getStateForPlugin(sessionId?: string, tabId?: string): BrowserState | null {
    return this.stateFor(this.operationPage(sessionId, tabId));
  }

  /** Rehydrate side-panel tabs after a renderer reload; DOM stays in Main. */
  getPages(sessionId: string): BrowserState[] {
    if (!this.deps.isPluginLoaded(BROWSER_PLUGIN_ID)) return [];
    return [...this.pages.values()].filter((page) => page.sessionId === sessionId && page.tabId !== null)
      .map((page) => this.stateFor(page) ?? {
        url: "", title: "", isLoading: page.navigating, canGoBack: false, canGoForward: false,
        ...this.contextFor(page),
      });
  }

  openExternal(sessionId?: string, tabId?: string): void {
    const page = this.operationPage(sessionId, tabId);
    if (page.started) page.pane.openExternal();
  }

  private requireWebContents(page: BrowserPage): WebContents {
    const wc = page.pane.getWebContents();
    if (!wc || wc.isDestroyed()) throw this.unavailableError("browser guest is not available");
    return wc;
  }

  async snapshot(sessionId?: string, tabId?: string): Promise<{ tree: string; url: string; title: string }> {
    return this.withPage(sessionId, tabId, (page) => {
      const wc = this.requireWebContents(page);
      return withCdpDeadline(page, wc, () => page.cdp.snapshot(wc), "snapshot");
    });
  }

  async screenshot(input: { fullPage?: boolean } = {}, sessionId?: string, tabId?: string): Promise<{ mimeType: string; data: string; path?: string }> {
    return this.withPage(sessionId, tabId, async (page) => {
      const shot = await captureScreenshotWithDeadline(page, (wc) => page.cdp.screenshot(wc, input));
      const scratch = this.deps.getScratchDir?.(sessionId ?? page.sessionId);
      if (!scratch) return shot;
      try {
        mkdirSync(scratch, { recursive: true });
        const path = join(scratch, `browser-screenshot-${Date.now()}.jpg`);
        writeFileSync(path, Buffer.from(shot.data, "base64"));
        return { ...shot, path };
      } catch { return shot; }
    });
  }

  async click(uid: string, sessionId?: string, tabId?: string): Promise<void> {
    return this.withPage(sessionId, tabId, (page) => page.pane.withStableViewport((wc) =>
      withCdpDeadline(page, wc, () => page.cdp.click(wc, uid), "click"),
    ));
  }
  async fill(uid: string, text: string, sessionId?: string, tabId?: string): Promise<void> {
    return this.withPage(sessionId, tabId, (page) => {
      const wc = this.requireWebContents(page);
      return withCdpDeadline(page, wc, () => page.cdp.fill(wc, uid, text), "fill");
    });
  }
  async evaluate(expression: string, sessionId?: string, tabId?: string): Promise<unknown> {
    return this.withPage(sessionId, tabId, (page) => {
      const wc = this.requireWebContents(page);
      return withCdpDeadline(page, wc, () => page.cdp.evaluate(wc, expression), "evaluate");
    });
  }
  async console(
    limit?: number,
    sessionId?: string,
    tabId?: string,
  ): Promise<{ messages: ReturnType<BrowserCdp["console"]> }> {
    const page = this.operationPage(sessionId, tabId);
    // A page that never loaded has logged nothing; a released one reopens first.
    if (!page.started && !page.released && !page.restoring) return { messages: [] };
    return this.usePage(page, (page) => {
      const wc = this.requireWebContents(page);
      // Nothing is captured until the attach enables the console domains, and
      // enabling them replays what the page logged before, so the read waits
      // for the attach instead of answering an empty buffer.
      return withCdpDeadline(page, wc, async () => {
        await page.cdp.attach(wc);
        return { messages: page.cdp.console(limit) };
      }, "console");
    });
  }
  async cdpCommand(method: string, params?: unknown, sessionId?: string, tabId?: string): Promise<unknown> {
    return this.withPage(sessionId, tabId, (page) => {
      const wc = this.requireWebContents(page);
      if (method === "Page.captureScreenshot") {
        return captureScreenshotWithDeadline(page, (view) => page.cdp.send(view, method, params));
      }
      return withCdpDeadline(page, wc, () => page.cdp.send(wc, method, params), `cdp ${method}`);
    });
  }

  /**
   * Let the user choose an element on the visible page (#2393). One pick runs
   * at a time; switching or hiding the page, closing the tab, or a new pick
   * cancels it. Only the CDP round trips are bounded, not the user's choice.
   */
  async pickElement(sessionId?: string, tabId?: string): Promise<ElementPickResult> {
    const page = this.currentPage(sessionId, tabId);
    if (page !== this.active || !this.guestBounds()) {
      throw this.unavailableError("Element picking needs the visible Browser page.");
    }
    const previous = this.elementPick;
    this.cancelElementPick();
    const controller = new AbortController();
    const run = (async (): Promise<ElementPickResult> => {
      // The previous pick turns inspect mode and frame attaching off
      // asynchronously; starting before it finishes would let its cleanup
      // end this pick's.
      await previous?.settled;
      if (controller.signal.aborted) return { status: "cancelled" };
      const wc = this.requireWebContents(page);
      await withCdpDeadline(page, wc, () => page.cdp.attach(wc), "pick attach");
      return runElementPick(wc, controller.signal, (method, params, frameSession) =>
        withCdpDeadline(page, wc, () => wc.debugger.sendCommand(method, params ?? {}, frameSession), `pick ${method}`));
    })();
    const pick = { page, controller, settled: run.then(() => undefined, () => undefined) };
    this.elementPick = pick;
    try {
      return await run;
    } finally {
      if (this.elementPick === pick) this.elementPick = null;
    }
  }

  cancelElementPick(): void {
    const pick = this.elementPick;
    this.elementPick = null;
    pick?.controller.abort();
  }

  /** Resolve containment roots from the owning session, not the visible UI. */
  getFileRoots(sessionId?: string): Promise<readonly string[]> {
    return this.deps.getFileRoots(sessionId);
  }

  async previewFile(): Promise<{ ok: true } | { ok: false; content: string }> {
    if (!this.deps.isPluginLoaded(BROWSER_PLUGIN_ID)) return {
      ok: false, content: "BrowserPreview: the Browser plugin is disabled. Enable pi.browser in Plugins to preview HTML.",
    };
    return { ok: true };
  }

  closeTab(sessionId: string, tabId: string | null): void {
    const key = this.key(sessionId, tabId);
    const page = this.pages.get(key);
    if (page) {
      if (this.elementPick?.page === page) this.cancelElementPick();
      this.pages.delete(key);
      page.navigationVersion += 1;
      page.cdp.detach(page.pane.getWebContents() ?? undefined);
      page.pane.dispose();
      if (this.active === page) this.active = null;
    }
    this.locations.delete(key);
    if (this.selectedTabs.get(sessionId) === tabId) this.selectedTabs.delete(sessionId);
    if (this.connectedTabs.get(sessionId) === tabId) this.connectedTabs.delete(sessionId);
  }

  closeSession(sessionId: string): void {
    for (const page of [...this.pages.values()]) {
      if (page.sessionId !== sessionId) continue;
      this.closeTab(sessionId, page.tabId);
    }
    this.selectedTabs.delete(sessionId);
    this.connectedTabs.delete(sessionId);
    for (const key of this.locations.keys()) {
      if (JSON.parse(key)[0] === sessionId) this.locations.delete(key);
    }
  }

  dispose(): void { this.disposeGuest(); }

  /** Presentation is renderer-owned; page lifetime is not. */
  detachPresentation(): void {
    this.cancelElementPick();
    for (const page of this.pages.values()) page.pane.setVisible(false);
    this.active = null;
    this.chrome = null;
    this.hole = null;
    this.holePluginId = null;
  }

  disposeGuest(): void {
    for (const waiter of [...this.revealWaiters]) {
      this.rejectRevealWaiter(
        waiter,
        this.unavailableError("Browser view was closed before it became visible."),
      );
    }
    if (this.idleSweep) clearInterval(this.idleSweep);
    this.idleSweep = null;
    for (const page of this.pages.values()) {
      page.navigationVersion += 1;
      page.cdp.detach(page.pane.getWebContents() ?? undefined);
      page.pane.dispose();
    }
    this.pages.clear();
    this.locations.clear();
    this.selectedTabs.clear();
    this.connectedTabs.clear();
    this.detachPresentation();
  }

  private guestBounds(): BrowserRect | null {
    if (!this.chrome?.visible || !this.hole || this.holePluginId !== this.chrome.pluginId) return null;
    return clampGuestBounds(
      this.chrome.bounds,
      scaleGuestHole(this.hole, this.chrome.scale),
    );
  }

  private applyGuest(): void {
    if (!this.active) return;
    const bounds = this.guestBounds();
    if (!bounds || !this.active.started) {
      this.cancelElementPick();
      this.active.pane.setVisible(false);
      return;
    }
    this.active.pane.setBounds(bounds);
    this.active.pane.setVisible(true);
  }
}
