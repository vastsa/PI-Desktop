import {
  session,
  shell,
  WebContentsView,
  BrowserWindow,
  type WebContents,
} from "electron";
import { join, resolve } from "node:path";
import { builtinWindowBackground } from "@pi-desktop/shared";
import { PLUGIN_VIEW_ACTIVATE, PLUGIN_VIEW_STANDBY_QUERY } from "../shared/plugin-view-standby";
import type { PluginViewSelection } from "@pi-desktop/plugin-sdk";
import { BrowserBackingHost } from "./browser-backing-host";
import { getModuleDirectory } from "./module-path";
import { parseAllowedExternalUrl } from "./safe-open-external";
import { PanelSenders, pageGoneWithin, panelReadyWithin } from "./plugin-panel-senders";
import { SESSION_SCOPED_EVENTS } from "./plugin-session-scope";
import {
  PLUGIN_VIEW_LOCATION_EVENT,
  PLUGIN_VIEW_LOCATION_PARAM,
  normalizeLocation,
  planLocationDelivery,
  viewEntryUrl,
} from "./plugin-view-location";
import {
  scaleBoundsToDip,
  type PluginViewBounds,
} from "./plugin-view-bounds";
import { normalizePluginViewScale, pluginViewZoom } from "./plugin-view-scale";
import { pluginViewContextGone, type PluginViewContext } from "./plugin-view-scope";
import {
  applyPluginEgressPolicy,
  pluginSessionPartition,
  type PluginPanelBlockedRequest,
  type PluginPanelOpenRequest,
} from "./plugin-panel-host";
import {
  PLUGIN_PANEL_COMPOSER_FILE_LINES_ARGUMENT,
  PLUGIN_PANEL_EMBEDDED_ARGUMENT,
  PLUGIN_PANEL_LAUNCH_EVENT,
  PLUGIN_PANEL_LOCALE_ARGUMENT_PREFIX,
  type PluginPanelTheme,
} from "../shared/plugin-panel-chrome";

/**
 * Re-exported so the location contract stays addressable through the module
 * that owns the view lifecycle. The rules themselves live in
 * `plugin-view-location.ts`, free of Electron, so they stay unit-testable.
 */
export { PLUGIN_VIEW_LOCATION_EVENT, PLUGIN_VIEW_LOCATION_PARAM, viewEntryUrl };

/**
 * Plugin-contributed work panel views (ADR 0104).
 *
 * A view is the same isolated web page as a `ui.panel` window — sandboxed
 * preload, per-plugin persisted partition, `net.domains` egress allowlist — but
 * composited inside the main window at a rect the renderer measures, exactly as
 * `BrowserPane` does for the preview browser. The renderer stays the visibility
 * authority: a `WebContentsView` always draws above renderer content, so it
 * must be hidden whenever the view is not the active panel surface or a
 * blocking overlay is open.
 *
 * Views are cached rather than destroyed on tab switch so a plugin keeps its
 * scroll position and in-page state, bounded by `MAX_LIVE_VIEWS` so a user who
 * browses many plugins does not accumulate renderer processes forever.
 */

/** Live views kept warm; the least recently shown one is evicted past this. */
const MAX_LIVE_VIEWS = 4;

export type PluginViewOpenRequest = {
  pluginId: string;
  viewId: string;
  locale: string;
  theme: PluginPanelTheme;
  /** Absolute path to the view's HTML entry. */
  htmlPath: string;
  composerFileLines?: boolean;
  initiallyDetached?: boolean;
  detachedTitle?: string;
  /** Egress allowlist from `manifest.net.domains`. */
  netDomains?: readonly string[];
  /** The install-time `net.anyHost` grant, passed through to the egress policy. */
  netAnyHost?: boolean;
  /**
   * What this view should show, when the opener knows (D320 follow-up).
   *
   * A work-panel view is opened either from the tool launcher, which has no
   * specific subject, from a chat file reference, which does, or by a plan or
   * goal approval artifact, whose host-chosen view receives the artifact path
   * (D452). The value is
   * opaque to the host: it travels as the entry URL's `piViewOpen` query
   * parameter on creation and as the `view:open` event afterwards, and the
   * plugin decides what it means. `pi.browser` uses its own chrome channel
   * instead and never receives this.
   */
  location?: string;
  requestId?: string;
  restoreOnly?: boolean;
  selection?: PluginViewSelection & { isCurrentSession: () => boolean };
  /**
   * Which page of a scoped view this is (`contributes.views[].scope`): one per
   * project or per conversation. Absent for the single page of a global view.
   */
  instance?: string;
  /** The project or conversation the page serves; written into its entry URL. */
  context?: PluginViewContext;
  /** A page of its own for a paired device, never shown on this computer. */
  remote?: { id: string; width: number; height: number };
};

export type { PluginViewBounds };

type LiveView = {
  key: string;
  pluginId: string;
  viewId: string;
  instance?: string;
  context?: PluginViewContext;
  view: WebContentsView;
  /** Absolute path to this view's HTML entry; its URL is rebuilt from it. */
  htmlPath: string;
  /** Monotonic counter; lowest value is the least recently shown. */
  usedAt: number;
  /**
   * What this view should show, or null when nothing specific was requested.
   * The page reads it from its own URL, so this is also the value a later
   * request is re-delivered against.
   */
  location: string | null;
  requestId?: string;
  deliveredRequestIds: Set<string>;
  /** False until the first document finished loading. */
  loaded: boolean;
  standby?: PluginViewOpenRequest;
  panel?: BrowserWindow;
  detachedTitle?: string;
  paired?: boolean;
  redocking?: boolean;
  trial?: boolean;
  editor?: boolean;
  remote?: boolean;
  selection?: PluginViewOpenRequest["selection"];
};

export function pluginViewKey(pluginId: string, viewId: string): string {
  return `${pluginId}/${viewId}`;
}

/** Live-view key: one page per view, or per project / conversation when scoped. */
function liveViewKey(pluginId: string, viewId: string, instance?: string): string {
  const base = pluginViewKey(pluginId, viewId);
  return instance ? `${base}#${instance}` : base;
}

const remoteViewKey = (id: string) => `remote:${id}`;

export class PluginViewHost {
  /** Keeps the pages of paired devices rendering without a window. */
  private readonly backing = new BrowserBackingHost();
  private views = new Map<string, LiveView>();
  private window: BrowserWindow | null = null;
  /** The one view currently attached to the window, if any. */
  private visibleKey: string | null = null;
  private wantedKey: string | null = null;
  private bounds: PluginViewBounds = { x: 0, y: 0, width: 0, height: 0 };
  /** Last CSS-pixel rect from the renderer, so zoom changes can rescale. */
  private lastCssBounds: PluginViewBounds | null = null;
  private clock = 0;
  /**
   * Appearance → Font size multiplier the app is painting at (D343). A docked
   * view repeats it as page zoom; see `plugin-view-scale.ts`.
   */
  private fontScale = 1;
  /** Factor already pushed to the live pages, so a resize does not re-push it. */
  private appliedZoom: number | null = null;
  private onBlockedRequest?: PluginPanelBlockedRequest;
  /**
   * Identity of the pages allowed to use the bridge, keyed by web contents. A
   * view keeps its plugin for as long as its page exists, not only while it is
   * cached in `views`, so a call that arrives while the view is being dropped
   * still belongs to its own plugin.
   */
  private senders = new PanelSenders();

  constructor(onBlockedRequest?: PluginPanelBlockedRequest) {
    this.onBlockedRequest = onBlockedRequest;
  }

  /**
   * Fired when the visible plugin view changes. The work-panel browser guest
   * clamps itself to this rect so it cannot cover chat/composer.
   */
  onSurface?: (
    surface: {
      pluginId: string;
      viewId: string;
      visible: boolean;
      bounds: PluginViewBounds;
      /**
       * Zoom the visible page is painting at. A chrome page that reports its
       * guest hole in its own CSS pixels (`pi.browser`) needs this to convert
       * back to DIP once the host applied the app's type scale.
       */
      scale: number;
    } | null,
  ) => void;

  /**
   * A paired page stays in this host when detached. Like a standalone panel,
   * it must not receive selection events until it is docked again.
   */
  broadcast(event: string, payload: unknown, filter?: (pluginId: string) => boolean): void {
    const dockedOnly = SESSION_SCOPED_EVENTS.has(event);
    const channel = `pi-plugin-panel-event:${event}`;
    for (const entry of this.views.values()) {
      if (entry.standby || (dockedOnly && (entry.panel || entry.remote))) continue;
      if (filter && !filter(entry.pluginId)) continue;
      const wc = entry.view.webContents;
      if (wc.isDestroyed()) continue;
      try {
        wc.send(channel, payload);
      } catch {
        // One view that cannot receive must not starve the others.
      }
    }
  }

  setWindow(window: BrowserWindow | null): void {
    if (this.window === window) return;
    this.detachVisible();
    this.unbindZoom();
    this.window = window;
    this.bindZoom();
  }

  private zoomListener: (() => void) | null = null;

  private bindZoom(): void {
    const contents = this.window && !this.window.isDestroyed() ? this.window.webContents : null;
    if (!contents || contents.isDestroyed()) return;
    const onChange = () => {
      if (this.lastCssBounds) {
        this.bounds = scaleBoundsToDip(this.lastCssBounds, this.currentZoomFactor());
      }
      const visible = this.visibleKey ? this.views.get(this.visibleKey) : null;
      visible?.view.setBounds(this.bounds);
      // The window zoom is part of the docked page zoom, so the pages follow it
      // and the surface carries the new factor behind the browser guest rect.
      this.resyncZoom();
    };
    try {
      contents.on("zoom-changed", onChange);
    } catch {
      // Older Electron may not emit zoom-changed; resize remeasures.
    }
    this.zoomListener = () => {
      try {
        contents.removeListener("zoom-changed", onChange);
      } catch {
        // contents already destroyed
      }
    };
  }

  private unbindZoom(): void {
    this.zoomListener?.();
    this.zoomListener = null;
  }

  onPanelDetached?: (ref: string) => void;
  onEditorVisible?: (ref: string) => void;

  markEditor(senderId: number | undefined, editor: boolean) {
    const entry = this.visibleKey && this.views.get(this.visibleKey);
    if (entry && entry.view.webContents.id === senderId) {
      if (editor) {
        for (const other of this.views.values()) if (!other.panel) other.editor = false;
      }
      entry.editor = editor;
    }
  }

  placementTarget(pluginId: string, sender: number | undefined, placement: "docked" | "detached") {
    const entry = [...this.views.values()].find(item => item.pluginId === pluginId && item.view.webContents.id === sender);
    if (!entry || entry.standby || !entry.loaded || !entry.detachedTitle ||
        (placement === "detached" ? entry.panel || this.visibleKey !== entry.key :
          !entry.panel || !entry.panel.isVisible() || entry.panel.isMinimized())) {
      throw new Error("PERMISSION_DENIED: view placement unavailable");
    }
    return entry;
  }

  moveView(entry: LiveView, placement: "docked" | "detached") {
    if (placement === "detached") {
      this.floatView(entry, { title: entry.detachedTitle!, width: 1100, height: 760 }, false, false);
    } else if (entry.panel) {
      this.returnView(entry, entry.panel);
    }
  }

  private returnView(entry: LiveView, win: BrowserWindow) {
    if (entry.panel !== win || win.isDestroyed()) return;
    if (this.wantedKey === entry.key && this.window && !this.window.isDestroyed()) {
      entry.redocking = true;
      this.setVisible(entry.pluginId, entry.viewId, true, entry.instance);
      return;
    }
    // Another tab or overlay owns the dock. Cache this page without revealing it.
    win.contentView.removeChildView(entry.view);
    entry.panel = undefined;
    win.destroy();
    entry.usedAt = ++this.clock;
    this.evictBeyondLimit();
    entry.view.webContents.send("pi-plugin-panel-event:view:placement", { placement: "docked" });
  }

  /** Reparent the sandboxed page; neither direction serializes or reloads it. */
  openPairedPanel(request: PluginPanelOpenRequest, viewId: string) {
    const { pluginId, title } = request;
    const key = liveViewKey(pluginId, viewId);
    const cold = !this.views.has(key);
    if (cold) this.createEntry({ ...request, viewId, initiallyDetached: true, detachedTitle: title }, false);
    this.floatView(this.views.get(key)!, request, true, cold);
  }

  private floatView(entry: LiveView, request: Pick<PluginPanelOpenRequest, "title" | "width" | "height" | "launch" | "resizable">,
    paired: boolean, cold: boolean) {
    const { key, pluginId, viewId } = entry;
    const { title, width, height, launch } = request;
    if ([...this.views.values()].some(other => other !== entry && other.pluginId === pluginId && other.panel)) {
      if (cold) this.destroy(key);
      throw new Error("This plugin already has a detached view");
    }
    const page = entry.view.webContents;
    if (entry.panel) {
      if (entry.panel.isMinimized()) entry.panel.restore();
      entry.panel.show();
      entry.panel.focus();
    } else {
      const attached = this.visibleKey === key;
      let panel: BrowserWindow | undefined;
      try {
        // Native frame: the embedded preload deliberately has no window controls.
        const win = panel = new BrowserWindow({ title, width, height, show: false,
          autoHideMenuBar: true, resizable: request.resizable ?? true,
          webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true } });
        const fit = () => {
          const [w, h] = win.getContentSize();
          entry.view.setBounds({ x: 0, y: 0, width: w, height: h });
        };
        if (attached) this.detachVisible();
        win.contentView.addChildView(entry.view);
        fit();
        win.on("resize", fit);
        if (!paired) win.on("close", event => {
          if (entry.panel !== win) return;
          event.preventDefault();
          this.returnView(entry, win);
        });
        win.once("closed", () => { if (entry.panel === win) this.destroy(key); });
        win.show();
        entry.panel = win;
        entry.redocking = false;
        entry.paired = paired;
        if (paired) {
          entry.editor = true;
          if (this.wantedKey === key) this.wantedKey = null;
        } else this.wantedKey = key;
      } catch (error) {
        if (panel && !panel.isDestroyed()) {
          if (panel.contentView.children.includes(entry.view)) panel.contentView.removeChildView(entry.view);
          panel.destroy();
        }
        if (cold) this.destroy(key);
        else if (attached) this.setVisible(pluginId, viewId, true, entry.instance);
        throw error;
      }
      if (paired) this.onPanelDetached?.(key);
    }
    const notify = () => {
      if (!entry.panel || page.isDestroyed()) return;
      page.send("pi-plugin-panel-event:view:placement", { placement: "detached" });
      if (launch) page.send(`pi-plugin-panel-event:${PLUGIN_PANEL_LAUNCH_EVENT}`, launch);
    };
    if (entry.loaded) notify();
    else page.once("did-finish-load", notify);
  }

  closePairedPanel(pluginId: string) {
    for (const entry of this.views.values()) {
      if (entry.pluginId === pluginId && entry.paired && entry.panel) entry.panel.close();
    }
  }

  panelForSender(pluginId: string, viewId: string, senderId?: number) {
    const entry = this.views.get(liveViewKey(pluginId, viewId));
    const panel = entry?.panel;
    if (!entry || !panel || panel.isDestroyed() || entry.view.webContents.id !== senderId) return;
    return (mode: unknown) => {
      if (mode === "edit" && entry.trial) {
        entry.trial = false;
        panel.restore();
        panel.show();
        panel.focus();
        return;
      }
      if (!panel.isVisible() || panel.isMinimized()) throw new Error("PERMISSION_DENIED: hidden panel");
      if (mode === "edit") return;
      const host = this.window;
      if (!host || host.isDestroyed()) throw new Error("UNAVAILABLE: main window");
      if (mode === "trial") {
        entry.trial = true;
        panel.minimize();
      } else if (mode !== "redock") throw new Error("PERMISSION_DENIED: detached panel");
      if (host.isMinimized()) host.restore();
      host.show();
      host.focus();
    };
  }

  /** Whether a live web contents exists for this view. */
  has(pluginId: string, viewId: string, instance?: string): boolean {
    return this.views.has(liveViewKey(pluginId, viewId, instance));
  }

  visibleViewForSender(senderId: number | undefined) {
    const entry = this.visibleKey ? this.views.get(this.visibleKey) : undefined;
    if (!entry || entry.view.webContents.id !== senderId || !this.window || this.window.isDestroyed() ||
        !this.window.isVisible() || this.window.isMinimized() || !this.window.contentView.children.includes(entry.view)) return null;
    return { pluginId: entry.pluginId, viewId: entry.viewId, instance: entry.instance };
  }

  isVisibleViewSender(senderId: number | undefined, key: string, htmlPath?: string): boolean {
    const entry = this.views.get(key);
    return senderId !== undefined && this.visibleKey === key &&
      entry?.view.webContents.id === senderId &&
      (htmlPath === undefined || resolve(entry.htmlPath) === resolve(htmlPath));
  }

  /**
   * The plugin owning a web contents, so `PluginPanelHost` can accept bridge
   * calls from docked views on the same channel it serves panel windows.
   */
  pluginIdForSender(senderId: number): string | null {
    return this.senders.pluginFor(senderId);
  }

  /** Open a page for a paired device and wait, bounded, until it has loaded. */
  async openRemote(request: PluginViewOpenRequest & { remote: NonNullable<PluginViewOpenRequest["remote"]> }): Promise<void> {
    this.createEntry(request, false);
    const { view } = this.views.get(remoteViewKey(request.remote.id))!;
    const { width, height } = request.remote;
    view.setBounds({ x: 0, y: 0, width, height });
    view.webContents.setBackgroundThrottling(false);
    this.backing.attach(view, { width, height });
    await panelReadyWithin(new Promise<void>((resolve, reject) => {
      view.webContents.once("did-finish-load", () => resolve());
      view.webContents.once("did-fail-load", (_event, _code, description) => reject(new Error(description)));
      view.webContents.once("destroyed", () => reject(new Error("the plugin page closed while loading")));
    }), request.pluginId);
  }

  remotePage(id: string): WebContents | null {
    const contents = this.views.get(remoteViewKey(id))?.view.webContents;
    return contents && !contents.isDestroyed() ? contents : null;
  }

  closeRemote(id: string): void {
    this.destroy(remoteViewKey(id));
  }

  /** Allocate and load trusted chrome without a location, sender grant or attachment. */
  prewarm(request: Omit<PluginViewOpenRequest, "location" | "selection" | "requestId" | "restoreOnly">): void {
    if (this.views.size < MAX_LIVE_VIEWS && !this.has(request.pluginId, request.viewId)) this.createEntry(request, true);
  }

  /**
   * Create the view if needed and mark it as the most recently used. Nothing is
   * attached here: the renderer follows with `setBounds` / `setVisible` once it
   * has measured the panel surface.
   *
   * Re-opening an already live view re-delivers its location — a second click
   * on the same chat reference is a request to show that file, not a cache
   * hit — and never tears the view down, so unsaved work inside a plugin is
   * not discarded by navigation.
   */
  open(request: PluginViewOpenRequest): void {
    const key = liveViewKey(request.pluginId, request.viewId, request.instance);
    const location = normalizeLocation(request.location);
    const existing = this.views.get(key);
    if (existing) {
      if (existing.panel && existing.paired) existing.redocking = true;
      const warm = existing.standby;
      if (warm) {
        // A racing first open gets its location in the cold entry URL. No active
        // document is ever reloaded to adopt appearance or fresh permissions.
        if (!existing.loaded || warm.htmlPath !== request.htmlPath || warm.theme !== request.theme || warm.locale !== request.locale ||
            warm.composerFileLines !== request.composerFileLines || warm.netAnyHost !== request.netAnyHost ||
            JSON.stringify(warm.netDomains) !== JSON.stringify(request.netDomains)) {
          this.destroy(key);
          this.createEntry(request, false);
          return;
        }
        existing.standby = undefined;
        this.senders.register(existing.view.webContents.id, request.pluginId);
        existing.view.webContents.send(PLUGIN_VIEW_ACTIVATE);
      }
      existing.detachedTitle = request.detachedTitle;
      existing.usedAt = ++this.clock;
      if (!request.restoreOnly || warm) this.deliverLocation(existing, location, request.requestId);
      if (request.selection) {
        existing.selection = request.selection;
        this.deliverSelection(existing);
      }
      return;
    }
    this.createEntry(request, false);
  }

  private createEntry(request: PluginViewOpenRequest, standby: boolean): void {
    const key = request.remote ? remoteViewKey(request.remote.id) : liveViewKey(request.pluginId, request.viewId, request.instance);
    const view = this.createView(request);
    const entry: LiveView = {
      ...(request.remote ? { remote: true } : {}),
      key,
      pluginId: request.pluginId,
      viewId: request.viewId,
      ...(request.instance ? { instance: request.instance } : {}),
      ...(request.context ? { context: request.context } : {}),
      view,
      htmlPath: request.htmlPath,
      detachedTitle: request.detachedTitle,
      usedAt: ++this.clock,
      location: normalizeLocation(request.location),
      requestId: request.requestId,
      deliveredRequestIds: new Set(request.requestId ? [request.requestId] : []),
      standby: standby ? request : undefined,
      loaded: false,
      selection: request.selection,
    };
    this.views.set(key, entry);
    // A docked view can call the bridge from its first script, so its identity is
    // registered before the document loads and released only when the page is
    // gone — never when the host merely drops the cached surface around it.
    const senderId = view.webContents.id;
    if (!standby) this.senders.register(senderId, request.pluginId);
    view.webContents.once("destroyed", () => {
      this.senders.release(senderId);
      if (this.views.get(key) === entry) this.destroy(key);
    });
    view.webContents.once("render-process-gone", () => { if (this.views.get(key) === entry) this.destroy(key); });
    view.webContents.once("did-finish-load", () => {
      entry.loaded = true;
      this.deliverSelection(entry);
      if (this.wantedKey === key && this.views.get(key) === entry) this.setVisible(request.pluginId, request.viewId, true, request.instance);
    });
    if (standby) {
      const url = new URL(viewEntryUrl(entry.htmlPath, null));
      url.searchParams.set(PLUGIN_VIEW_STANDBY_QUERY, "1");
      void view.webContents.loadURL(url.href).catch(() => {
        if (this.views.get(key) === entry && entry.standby) this.destroy(key);
      });
    } else this.load(entry);
    if (!request.initiallyDetached) this.evictBeyondLimit();
  }

  /**
   * Hand a view the subject it should show.
   *
   * A document that has not finished loading cannot have subscribed to the
   * event yet, so the location is written into its URL and the load restarted;
   * nothing has run, so nothing is lost. Once loaded, the view subscribes and
   * is told through the same preload event channel as every other panel event.
   */
  private deliverLocation(entry: LiveView, location: string | null, requestId?: string): void {
    if (requestId && entry.deliveredRequestIds.has(requestId)) return;
    const delivery = planLocationDelivery(entry.location, location, entry.loaded, {
      previousRequestId: entry.requestId, requestId,
    });
    if (delivery.kind === "none") return;
    // The page reads its subject from the URL it was loaded with, so the
    // remembered value has to follow every accepted request.
    entry.location = delivery.location;
    entry.requestId = requestId;
    if (requestId) {
      entry.deliveredRequestIds.add(requestId);
    }
    if (delivery.kind === "reload") {
      this.load(entry);
      return;
    }
    const wc = entry.view.webContents;
    if (wc.isDestroyed()) return;
    wc.send(`pi-plugin-panel-event:${PLUGIN_VIEW_LOCATION_EVENT}`, {
      path: delivery.location,
      ...(requestId ? { requestId } : {}),
    });
  }

  private deliverSelection(entry: LiveView): void {
    if (!entry.loaded || !entry.selection) return;
    const { sessionId, text, isCurrentSession } = entry.selection;
    entry.selection = undefined;
    const contents = entry.view.webContents;
    if (!contents.isDestroyed() && isCurrentSession()) {
      contents.send("pi-plugin-panel-event:view:selection", { sessionId, text });
    }
  }

  private load(entry: LiveView): void {
    void entry.view.webContents
      .loadURL(viewEntryUrl(entry.htmlPath, entry.location, entry.context, entry.requestId))
      .catch(() => {
        // Load failures surface to the user as the tab's empty state; the view
        // stays cached so a plugin reload can retry into the same slot.
      });
  }

  setBounds(bounds: PluginViewBounds): void {
    // Renderer measures CSS pixels; WebContentsView.setBounds wants DIPs.
    this.lastCssBounds = {
      x: Number(bounds.x) || 0,
      y: Number(bounds.y) || 0,
      width: Number(bounds.width) || 0,
      height: Number(bounds.height) || 0,
    };
    this.bounds = scaleBoundsToDip(this.lastCssBounds, this.currentZoomFactor());
    const visible = this.visibleKey ? this.views.get(this.visibleKey) : null;
    visible?.view.setBounds(this.bounds);
    this.syncZoom();
    this.emitSurface();
  }

  /**
   * Follow the app's Appearance type scale (D343). A docked view is its own web
   * page, so `--font-scale` on the app document cannot reach it; the host
   * repeats the same factor as that page's zoom. Live views are rescaled in
   * place, so neither plugin state nor scroll position is lost.
   */
  setFontScale(scale: number): void {
    const next = normalizePluginViewScale(scale);
    if (next === this.fontScale) return;
    this.fontScale = next;
    this.resyncZoom();
  }

  /**
   * Re-assert the composed zoom after the window's own zoom changed. Menu Zoom
   * In / Out / Reset scale the app page only, so without this the docked pages
   * would keep the old factor and drift out of proportion with the app.
   */
  resyncZoom(): void {
    this.applyZoomToAll(this.viewZoom());
    if (this.visibleKey) this.emitSurface();
  }

  private currentZoomFactor(): number {
    const contents = this.window && !this.window.isDestroyed() ? this.window.webContents : null;
    if (!contents || contents.isDestroyed()) return 1;
    const zoom = Number(contents.getZoomFactor());
    return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  }

  /** Zoom every docked page paints at: the app type scale times window zoom. */
  private viewZoom(): number {
    return pluginViewZoom(this.fontScale, this.currentZoomFactor());
  }

  /**
   * Re-apply the factor only when it drifted. The renderer re-measures a zoomed
   * window by reporting bounds again, so this is the path that catches a zoom
   * whose `zoom-changed` never arrived (menu zoom, restored window) without
   * poking every page on each resize frame.
   */
  private syncZoom(): void {
    const zoom = this.viewZoom();
    if (zoom === this.appliedZoom) return;
    this.applyZoomToAll(zoom);
  }

  private applyZoomToAll(zoom: number): void {
    this.appliedZoom = zoom;
    for (const entry of this.views.values()) {
      if (!entry.remote) this.applyZoom(entry.view.webContents, zoom);
    }
  }

  private applyZoom(wc: WebContents, zoom: number): void {
    if (wc.isDestroyed()) return;
    try {
      wc.setZoomFactor(zoom);
    } catch {
      // A page being torn down rejects the change; its next load re-applies it.
    }
  }

  /**
   * Show exactly one view, or none.
   *
   * Only one work panel surface is on screen at a time, so showing a view
   * implicitly detaches whichever was attached before. That keeps a stale view
   * from lingering above the renderer when the user switches tabs quickly.
   */
  setVisible(pluginId: string, viewId: string, visible: boolean, instance?: string): void {
    if (!visible) {
      // Hiding names the view, not the page: by the time a scoped view's tab
      // is torn down the shell may already be in another project or
      // conversation, and a stale page must never stay composited on top.
      const isThisView = (key: string | null) => {
        const entry = key ? this.views.get(key) : undefined;
        return !!entry && entry.pluginId === pluginId && entry.viewId === viewId;
      };
      if (isThisView(this.wantedKey)) this.wantedKey = null;
      if (isThisView(this.visibleKey)) this.detachVisible();
      return;
    }
    const key = liveViewKey(pluginId, viewId, instance);
    const entry = this.views.get(key);
    if (!entry || entry.standby || (entry.panel && entry.paired && !entry.redocking)) return;
    if (this.visibleKey && this.visibleKey !== key) this.detachVisible();
    this.wantedKey = key;
    if (!entry.loaded || (entry.panel && !entry.redocking)) return;
    entry.usedAt = ++this.clock;
    if (!this.window || this.window.isDestroyed()) return;
    const panel = entry.panel;
    const changed = this.visibleKey !== key;
    try {
      if (panel) panel.contentView.removeChildView(entry.view);
      if (!this.window.contentView.children.includes(entry.view)) this.window.contentView.addChildView(entry.view);
      entry.view.setBounds(this.bounds);
    } catch (error) {
      if (panel && !panel.isDestroyed()) {
        if (this.window.contentView.children.includes(entry.view)) this.window.contentView.removeChildView(entry.view);
        panel.contentView.addChildView(entry.view);
        entry.redocking = false;
        if (entry.paired) this.onPanelDetached?.(entry.key);
      }
      if (panel) {
        this.wantedKey = null;
        return;
      }
      throw error;
    }
    this.visibleKey = key;
    if (panel) {
      entry.panel = undefined;
      entry.redocking = entry.trial = false;
      panel.destroy();
      entry.view.webContents.send("pi-plugin-panel-event:view:placement", { placement: "docked" });
    }
    if (changed && entry.editor) this.onEditorVisible?.(pluginViewKey(pluginId, viewId));
    if (changed) entry.view.webContents.send("pi-plugin-panel-event:view:visible", { visible: true });
    this.emitSurface();
  }

  close(pluginId: string, viewId: string, instance?: string): void {
    const key = liveViewKey(pluginId, viewId, instance);
    const entry = this.views.get(key);
    if (!entry?.panel || !entry.paired) this.destroy(key);
  }

  /**
   * Drop every scoped page whose context is gone, across plugins: a deleted
   * conversation's pages, or every page of a removed project.
   */
  closeContext(gone: { sessionId: string } | { projectPath: string }): void {
    for (const [key, entry] of [...this.views]) {
      if (pluginViewContextGone(entry.context, gone)) this.destroy(key);
    }
  }

  /** Drop every view a plugin owns — disable, uninstall, reload, or crash. */
  closePlugin(pluginId: string): void {
    for (const [key, entry] of [...this.views]) {
      if (entry.pluginId === pluginId) this.destroy(key);
    }
  }

  /**
   * Drop every view and wait, bounded, for the pages to be gone, so a caller
   * that is about to stop the plugin runtime knows no view page can still call
   * it. Shutdown sequences this before that stop.
   */
  async dispose(): Promise<void> {
    await Promise.allSettled(
      [...this.views.values()].map(async (entry) => {
        // Captured while the view is alive; `destroy` closes the page below.
        const page = entry.view.webContents;
        this.destroy(entry.key);
        await pageGoneWithin(page);
      }),
    );
  }

  private destroy(key: string): void {
    const entry = this.views.get(key);
    if (!entry) return;
    if (this.wantedKey === key) this.wantedKey = null;
    if (this.visibleKey === key) this.detachVisible();
    this.views.delete(key);
    if (entry.remote) this.backing.detach(entry.view);
    const panel = entry.panel;
    entry.panel = undefined;
    if (panel && !panel.isDestroyed()) panel.destroy();
    // Electron clears the getter before emitting "destroyed".
    const page = entry.view.webContents;
    if (page && !page.isDestroyed()) page.close();
  }

  /**
   * Detach the on-screen view without closing its page (renderer reload path).
   *
   * A renderer reload drops the React tree that owns plugin-view visibility.
   * The native view would keep compositing above the fresh renderer as an
   * orphan layer nothing can hide or close — its owning tab is gone and the
   * new tree starts with an empty panel. Main therefore detaches on every
   * main-frame navigation; the reloaded renderer re-attaches a view through
   * the normal open/setVisible path when the user opens the tab again.
   */
  hideVisibleView(): void {
    this.detachVisible();
  }

  private detachVisible(): void {
    this.wantedKey = null;
    const entry = this.visibleKey ? this.views.get(this.visibleKey) : null;
    this.visibleKey = null;
    if (entry && this.window && !this.window.isDestroyed()) {
      const children = this.window.contentView.children;
      if (children.includes(entry.view)) {
        this.window.contentView.removeChildView(entry.view);
      }
    }
    this.emitSurface();
  }

  private emitSurface(): void {
    if (!this.onSurface) return;
    const entry = this.visibleKey ? this.views.get(this.visibleKey) : null;
    if (!entry) {
      this.onSurface(null);
      return;
    }
    this.onSurface({
      pluginId: entry.pluginId,
      viewId: entry.viewId,
      visible: true,
      bounds: this.bounds,
      scale: this.viewZoom(),
    });
  }

  /** Evict least-recently-shown views, never the one currently on screen. */
  private evictBeyondLimit(): void {
    // Detached windows have their own lifetime. They must neither evict the
    // next docked page being created nor be evicted by browsing other tabs.
    while ([...this.views.values()].filter(entry => !entry.panel && !entry.remote).length > MAX_LIVE_VIEWS) {
      const candidates = [...this.views.values()]
        .filter((entry) => entry.key !== this.visibleKey)
        .filter(entry => !entry.panel && !entry.remote && !entry.editor && entry.usedAt !== this.clock)
        .sort((a, b) => a.usedAt - b.usedAt);
      const oldest = candidates[0];
      if (!oldest) return;
      this.destroy(oldest.key);
    }
  }

  private createView(request: PluginViewOpenRequest): WebContentsView {
    const ses = session.fromPartition(pluginSessionPartition(request.pluginId), {
      cache: true,
    });
    applyPluginEgressPolicy(ses, {
      pluginId: request.pluginId,
      netDomains: request.netDomains,
      netAnyHost: request.netAnyHost,
      onBlockedRequest: this.onBlockedRequest,
    });

    const view = new WebContentsView({
      webPreferences: {
        session: ses,
        preload: join(
          getModuleDirectory(import.meta.url),
          "../preload/plugin-panel.js",
        ),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
        additionalArguments: [
          `${PLUGIN_PANEL_LOCALE_ARGUMENT_PREFIX}${encodeURIComponent(request.locale)}`,
          `--pi-plugin-panel-theme=${request.theme}`,
          PLUGIN_PANEL_EMBEDDED_ARGUMENT,
          ...(request.initiallyDetached ? ["--pi-plugin-initial-panel"] : []),
          ...(request.composerFileLines
            ? [PLUGIN_PANEL_COMPOSER_FILE_LINES_ARGUMENT]
            : []),
        ],
      },
    });
    view.setBackgroundColor(builtinWindowBackground(request.theme));
    const wc = view.webContents;
    // A docked view gets exactly one web contents. `window.open` would mint a
    // chromeless window outside the egress policy applied above.
    wc.setWindowOpenHandler(({ url }) => {
      // A link tapped on a phone must not open a browser window here.
      const allowed = request.remote ? null : parseAllowedExternalUrl(url);
      if (allowed) void shell.openExternal(allowed);
      return { action: "deny" };
    });
    // A page renders at 100% until the host can touch it, so set the factor now
    // and again on each fresh document: the first paint is already sized.
    const zoom = () => (request.remote ? 1 : this.viewZoom());
    this.applyZoom(wc, zoom());
    wc.on("dom-ready", () => this.applyZoom(wc, zoom()));
    return view;
  }
}
