import {
  app, BrowserWindow, Menu, nativeImage, nativeTheme, powerSaveBlocker, screen, Tray,
  type MenuItemConstructorOptions,
} from "electron";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  APP_MENU_COMMANDS,
  APP_NAME,
  IPC,
  isThemeColorScheme,
  traySessionTitle,
  migrateKeybindingOverrides,
  resolveFontScale,
  type AppMenuCommand,
  type CloseBehavior,
  type KeybindingOverrides,
  type NativeMenuAction,
} from "@pi-desktop/shared";
import { catalogs, resolveLocale } from "@pi-desktop/i18n";
import { installApplicationMenu } from "../application-menu";
import { isWindowFullScreen, setWindowFullScreen } from "../window-fullscreen";
import { planMaximizeToggle, windowedRestoreBounds } from "../window-maximize";
import { createTraySessions } from "../tray-sessions";
import { createRendererStallRecovery } from "./renderer-stall";
import { createWindow, type WindowLifecycleState } from "./window";
import { windowToggleAction } from "./window-visibility";
import type { BrowserHost } from "../browser-host";
import type { Logger } from "../logger";
import type { PluginRuntime } from "../plugin-runtime";
import type { PluginViewHost } from "../plugin-view-host";
import type { HostProcess } from "../host-process";
import { syncPluginDisplayLocale } from "../plugin-display-locale";
import { createPowerSaveBlockerController } from "../keep-awake";
import type { PluginAppearance } from "../../shared/plugin-panel-chrome";
import { resolvePluginAppearance } from "../plugin-appearance";
import { settleWithAbort } from "../menu-command-delivery";

export type ApplicationLifecycleState = {
  windowCreationPromise: Promise<void> | null;
  applicationBooted: boolean;
  pendingApplicationMenuCommands: AppMenuCommand[];
  appliedMenuSettings: string | null;
};

export type ApplicationAppearanceState = {
  updaterLocale: string;
  pluginPanelTheme: "light" | "dark";
  appThemePreference: string;
  /** Appearance type scale the app is painting (D343 / ADR 0180). */
  fontScale: number;
  broadcastAppearanceSignature: string;
};

export type ApplicationLifecycleDependencies = {
  state: WindowLifecycleState;
  appState: ApplicationLifecycleState;
  appearanceState: ApplicationAppearanceState;
  dataDir: string;
  isDevelopmentBuild: boolean;
  windowsAllowedToClose: WeakSet<BrowserWindow>;
  windowMinWidth: number;
  windowMinHeight: number;
  windowBoundsSettleMs: number;
  workPanelNativeResizeSettleMs: number;
  applyWorkPanelReservation: () => any;
  markWorkPanelChatResizeActive: () => void;
  workPanelMinimumWindowWidth: () => number;
  observedWorkPanelBaseBounds: (...args: any[]) => any;
  classifyDisplayTransition: (...args: any[]) => any;
  sendToRenderer: (channel: string, payload: unknown) => void;
  safeOpenExternal: (rawUrl: unknown) => Promise<void>;
  showPluginLauncher: () => Promise<void>;
  askCloseBehavior: (window: BrowserWindow) => Promise<CloseBehavior | null>;
  applyCloseBehavior: (behavior: CloseBehavior) => void;
  browserHost: BrowserHost;
  pluginViews: PluginViewHost;
  plugins: PluginRuntime;
  logger: Pick<Logger, "app">;
  refreshReleaseNotes: () => void;
  applyPluginLauncherShortcut: (keybindings?: KeybindingOverrides) => void;
  applyToggleWindowShortcut: (keybindings?: KeybindingOverrides) => void;
  broadcastPluginPanelEvent: (event: string, payload: unknown) => void;
  getHost: () => HostProcess | null;
  getRunningSessionIds: () => Iterable<string>;
};

export function createApplicationLifecycle({
  state,
  appState,
  appearanceState,
  dataDir,
  isDevelopmentBuild,
  windowsAllowedToClose,
  windowMinWidth,
  windowMinHeight,
  windowBoundsSettleMs,
  workPanelNativeResizeSettleMs,
  applyWorkPanelReservation,
  markWorkPanelChatResizeActive,
  workPanelMinimumWindowWidth,
  observedWorkPanelBaseBounds,
  classifyDisplayTransition,
  sendToRenderer,
  safeOpenExternal,
  showPluginLauncher,
  askCloseBehavior,
  applyCloseBehavior,
  browserHost,
  pluginViews,
  plugins,
  logger,
  refreshReleaseNotes,
  applyPluginLauncherShortcut,
  applyToggleWindowShortcut,
  broadcastPluginPanelEvent,
  getHost,
  getRunningSessionIds,
}: ApplicationLifecycleDependencies) {
  const getLocale = () => appearanceState.updaterLocale || app.getLocale();
  const recovery = createRendererStallRecovery(logger, getLocale, getRunningSessionIds);
  const traySessions = createTraySessions({
    getHost,
    getRunningSessionIds,
    isQuitting: () => state.quitting,
    onChanged: () => updateTrayMenu(),
    logger,
  });
  let trayActivationGeneration = 0;
  let trayIconSizePx = 0;

  function applyDevelopmentBranding() {
    if (process.platform !== "darwin" || !isDevelopmentBuild || !app.dock) return;

    const iconPath = join(app.getAppPath(), "build", "icon_1024.png");
    const icon = nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) {
      logger.app("lifecycle", "warn", "development dock icon missing", {
        data: { iconPath },
      });
      return;
    }

    app.dock.setIcon(icon);
  }

  function trayIconPath() {
    const resourceRoot = app.isPackaged
      ? process.resourcesPath
      : join(app.getAppPath(), "build");
    // tray-icon.png is icon.png cropped to its tile so the mark fills the
    // tray slot like neighboring icons (issue #2818).
    const candidates =
      process.platform === "darwin"
        ? [join(resourceRoot, "tray-icon-mac.png"), join(resourceRoot, "tray-icon.png")]
        : [join(resourceRoot, "tray-icon.png")];
    return candidates.find((candidate) => existsSync(candidate)) ?? null;
  }

  /**
   * Tray icon size in physical pixels. Windows renders the tray at the
   * primary display's DPI, so a fixed 16px bitmap gets stretched blurry at
   * high display scaling; resize the source to the physical size instead
   * (issue #2784). macOS status items and Linux status notifiers take a
   * logical size, so they keep the fixed px below.
   */
  function trayIconSize() {
    if (process.platform === "darwin") return { width: 18, height: 18 };
    if (process.platform !== "win32") return { width: 16, height: 16 };
    const factor = screen.getPrimaryDisplay().scaleFactor;
    const size = Math.max(16, Math.round(16 * factor));
    return { width: size, height: size };
  }

  function hasVisibleWindow(): boolean {
    return BrowserWindow.getAllWindows().some(
      (window) => !window.isDestroyed() && window.isVisible(),
    );
  }

  function restoreMainWindow() {
    void ensureWindow()
      .then(() => {
        const window = state.mainWindow;
        if (!window || window.isDestroyed()) return;
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
      })
      .catch((error) => {
      logger.app("diagnostics", "error", "tray restore failed", {
          data: String(error),
        });
      });
  }

  async function activateTraySession(sessionId: string | null) {
    const generation = ++trayActivationGeneration;
    await ensureWindow();
    const window = state.mainWindow;
    if (!window || window.isDestroyed() || !(await waitForMenuRenderer(window))) return;
    if (generation !== trayActivationGeneration) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    if (sessionId) await traySessions.refresh();
    if (
      generation !== trayActivationGeneration ||
      window !== state.mainWindow ||
      window.isDestroyed()
    ) return;
    if (sessionId && !traySessions.canActivate(sessionId)) return;
    sendToRenderer(IPC.event.traySessionActivated, { sessionId });
  }

  function dispatchTrayActivation(sessionId: string | null) {
    void activateTraySession(sessionId).catch((error) => {
      logger.app("diagnostics", "error", "tray session activation failed", {
        data: String(error),
      });
    });
  }

  /**
   * One press of the merged window shortcut (D438): hide the window the user is
   * looking at, otherwise bring it back. Hiding is `Window.hide()` and never
   * the close path, so it raises no close-behaviour prompt, destroys no window,
   * and quits nothing — the tray (or the same key again) is the way back.
   */
  function toggleMainWindow() {
    const window = state.mainWindow;
    if (window && !window.isDestroyed() && windowToggleAction(window) === "hide") {
      window.hide();
      return;
    }
    restoreMainWindow();
  }

  function updateTrayMenu(locale = getLocale()) {
    if (!state.tray) return;
    const catalog = catalogs[resolveLocale(locale)];
    const labels = catalog.tray;
    const template: MenuItemConstructorOptions[] = [{ label: labels.open, click: restoreMainWindow }];
    for (const group of traySessions.getGroups()) {
      template.push({ type: "separator" }, { label: labels[group.kind], enabled: false });
      for (const session of group.sessions) {
        const title = traySessionTitle(session.title, catalog.chat.untitledTask);
        template.push({
          label: process.platform === "darwin" ? title : title.replace(/&/g, "&&"),
          click: () => dispatchTrayActivation(session.id),
        });
      }
      if (group.hasMore) {
        template.push({ label: labels.viewMore, click: () => dispatchTrayActivation(null) });
      }
    }
    template.push(
      { type: "separator" },
      recovery.trayItem(catalog.rendererStall.recover, restoreMainWindow),
      { label: labels.quit, click: () => app.quit() },
    );
    state.tray.setContextMenu(Menu.buildFromTemplate(template));
  }

  function loadTraySource() {
    const iconPath = trayIconPath();
    if (!iconPath) {
      logger.app("lifecycle", "warn", "tray icon missing", {
        data: { packaged: app.isPackaged, resourcesPath: process.resourcesPath },
      });
      return null;
    }

    const source = nativeImage.createFromPath(iconPath);
    if (source.isEmpty()) {
      logger.app("lifecycle", "warn", "tray icon could not be loaded", {
        data: { iconPath },
      });
      return null;
    }
    return source;
  }

  /**
   * Rebuild the tray bitmap when the primary display's scale changes at
   * runtime (user changes Windows display scaling, or the primary display
   * itself changes). Without this the shell keeps stretching the icon created
   * at startup scale (issue #2784). The size check makes repeated topology
   * events cheap no-ops while the effective size is unchanged.
   */
  function refreshTrayIconOnDpiChange() {
    const size = trayIconSize();
    if (!state.tray || size.width === trayIconSizePx) return;
    const source = loadTraySource();
    if (!source) return;
    state.tray.setImage(source.resize(size));
    trayIconSizePx = size.width;
  }

  function createTray() {
    if (state.tray) return;
    const source = loadTraySource();
    if (!source) return;
    const size = trayIconSize();
    const icon = source.resize(size);
    if (process.platform === "darwin") icon.setTemplateImage(true);

    state.tray = new Tray(icon);
    trayIconSizePx = size.width;
    state.tray.setToolTip(APP_NAME);
    // macOS single-click opens its attached menu without focusing/reading a conversation.
    // mouse-enter/move/leave replace the native NSStatusItem with a custom view,
    // which hides the menu-bar extra. Keep hover retry on Windows/Linux only.
    if (process.platform !== "darwin") {
      state.tray.on("click", restoreMainWindow);
      state.tray.on("mouse-enter", () => { void traySessions.refresh(); });
      state.tray.on("right-click", () => { void traySessions.refresh(); });
    }
    state.tray.on("double-click", restoreMainWindow);
    updateTrayMenu();
    void traySessions.refresh();
    if (process.platform === "win32") {
      // Same topology events as the window minimum-size reconciliation: a
      // scale change fires display-metrics-changed, a primary-display switch
      // fires display-added/removed. The refresh no-ops when the size is
      // unchanged. The tray lives for the app lifetime, so no removal.
      screen.on("display-metrics-changed", refreshTrayIconOnDpiChange);
      screen.on("display-added", refreshTrayIconOnDpiChange);
      screen.on("display-removed", refreshTrayIconOnDpiChange);
    }
  }



  function resetMenuRendererReady(window: BrowserWindow) {
    state.menuRendererReadyGate?.resolve();
    let resolve: () => void = () => undefined;
    const promise = new Promise<void>((ready) => {
      resolve = ready;
    });
    state.menuRendererReadyGate = {
      window,
      ready: false,
      promise,
      resolve,
    };
  }

  function markMenuRendererReady(window: BrowserWindow): boolean {
    const gate = state.menuRendererReadyGate;
    if (gate?.window !== window || window.isDestroyed()) return false;
    gate.ready = true;
    gate.resolve();
    return true;
  }

  async function waitForMenuRenderer(
    window: BrowserWindow,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const gate = state.menuRendererReadyGate;
    if (gate?.window !== window) return false;
    const settled = await settleWithAbort(gate.promise, signal);
    if (settled.status === "aborted") return false;
    return (
      state.menuRendererReadyGate === gate &&
      gate.ready &&
      state.mainWindow === window &&
      !window.isDestroyed() &&
      !window.webContents.isDestroyed() &&
      !signal?.aborted
    );
  }

  /**
   * Bring the main window to the foreground for a trusted user action:
   * recreate it when hidden, wait for its renderer, then restore, show and
   * focus it. Mirrors tray session activation so explicit plugin navigation
   * enters the target session through the same ready renderer.
   */
  async function revealMainWindowForUserAction(): Promise<boolean> {
    await ensureWindow();
    const window = state.mainWindow;
    if (!window || window.isDestroyed()) return false;
    if (!(await waitForMenuRenderer(window))) return false;
    if (window !== state.mainWindow || window.isDestroyed()) return false;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return true;
  }

  function createWindowForLifecycle(): Promise<void> {
    return createWindow({
      state, installRendererMonitor: recovery.install,
      dataDir,
      windowMinWidth,
      windowMinHeight,
      windowBoundsSettleMs,
      workPanelNativeResizeSettleMs,
      windowsAllowedToClose,
      applyWorkPanelReservation,
      markWorkPanelChatResizeActive,
      workPanelMinimumWindowWidth,
      observedWorkPanelBaseBounds,
      classifyDisplayTransition,
      resetMenuRendererReady,
      safeOpenExternal,
      showPluginLauncher,
      askCloseBehavior,
      applyCloseBehavior,
      createTray,
      browserHost,
      pluginViews,
      logger,
    });
  }

  async function ensureWindow(): Promise<boolean> {
    if (appState.windowCreationPromise) {
      await appState.windowCreationPromise;
      return true;
    }
    if (state.mainWindow && !state.mainWindow.isDestroyed()) return false;

    const creation = createWindowForLifecycle();
    appState.windowCreationPromise = creation;
    try {
      await creation;
      return true;
    } finally {
      if (appState.windowCreationPromise === creation) appState.windowCreationPromise = null;
    }
  }

  async function deliverApplicationMenuCommand(
    command: AppMenuCommand,
    options?: { signal?: AbortSignal },
  ): Promise<boolean> {
    const signal = options?.signal;
    if (signal?.aborted) return false;
    if (signal) {
      const ensured = await settleWithAbort(ensureWindow(), signal);
      if (ensured.status === "aborted") return false;
      if (ensured.status === "rejected") throw ensured.error;
    } else {
      await ensureWindow();
    }
    const window = state.mainWindow;
    if (!window || window.isDestroyed()) return false;
    if (signal?.aborted) return false;
    const ready = signal
      ? await waitForMenuRenderer(window, signal)
      : await waitForMenuRenderer(window);
    if (!ready) return false;
    if (signal) {
      if (signal.aborted) return false;
      if (
        window !== state.mainWindow ||
        window.isDestroyed() ||
        window.webContents.isDestroyed()
      ) {
        return false;
      }
    }
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    sendToRenderer(IPC.event.menuCommand, { command });
    return true;
  }

  function dispatchApplicationMenuCommand(command: AppMenuCommand) {
    if (!APP_MENU_COMMANDS.includes(command)) return;
    if (!appState.applicationBooted) {
      appState.pendingApplicationMenuCommands.push(command);
      return;
    }
    void deliverApplicationMenuCommand(command).catch((error) => {
      logger.app("diagnostics", "error", "application menu command failed", {
        data: String(error),
      });
    });
  }

  /**
   * Window zoom composes with the Appearance type scale inside a docked plugin
   * view, so a zoom applied to the main window has to reach those pages too.
   * Otherwise a panel that was in proportion drifts as soon as the user zooms
   * the app. A detached plugin window zooms only itself.
   */
  function resyncDockedPluginZoom(target: BrowserWindow) {
    if (target !== state.mainWindow) return;
    pluginViews.resyncZoom();
  }

  function executeNativeMenuAction(
    action: NativeMenuAction,
    target: BrowserWindow | null = state.mainWindow,
  ) {
    if (action === "restoreMainWindow" || action === "toggleMainWindow") {
      if (action === "restoreMainWindow") restoreMainWindow();
      else toggleMainWindow();
      const window = state.mainWindow;
      return {
        maximized: Boolean(window && !window.isDestroyed() && window.isMaximized()),
        fullScreen: Boolean(window && !window.isDestroyed() && isWindowFullScreen(window)),
      };
    }
    if (!target || target.isDestroyed()) {
      return { maximized: false, fullScreen: false };
    }

    const contents = target.webContents;
    switch (action) {
      case "undo":
        contents.undo();
        break;
      case "redo":
        contents.redo();
        break;
      case "cut":
        contents.cut();
        break;
      case "copy":
        contents.copy();
        break;
      case "paste":
        contents.paste();
        break;
      case "selectAll":
        contents.selectAll();
        break;
      case "reload":
        contents.reload();
        break;
      case "zoomIn":
        contents.setZoomFactor(Math.min(3, contents.getZoomFactor() * 1.1));
        resyncDockedPluginZoom(target);
        break;
      case "zoomOut":
        contents.setZoomFactor(Math.max(0.5, contents.getZoomFactor() / 1.1));
        resyncDockedPluginZoom(target);
        break;
      case "resetZoom":
        contents.setZoomFactor(1);
        resyncDockedPluginZoom(target);
        break;
      case "toggleFullScreen": {
        // Entering fullscreen from a maximized window leaves both flags set on
        // Windows: `setFullScreen` does not clear the maximize state, and the
        // maximized state is what `refitWindowToWorkArea` reads first to bail
        // out. The result is a window that never fits itself back into the
        // current work area and ends up stranded on another display (issue
        // #1655). Unmaximize first, then toggle — and remember the windowed
        // state so leaving fullscreen returns to what the user actually had
        // rather than a restored-size window.
        if (!isWindowFullScreen(target)) {
          const wasMaximized = target.isMaximized();
          if (wasMaximized) target.unmaximize();
          if (wasMaximized) {
            target.once("leave-full-screen", () => {
              if (target.isDestroyed() || isWindowFullScreen(target)) return;
              target.maximize();
            });
          }
          setWindowFullScreen(
            target,
            true,
            process.platform === "win32" && target === state.mainWindow,
          );
          break;
        }
        setWindowFullScreen(
          target,
          false,
          process.platform === "win32" && target === state.mainWindow,
        );
        break;
      }
      case "minimize":
        target.minimize();
        break;
      case "toggleMaximize":
        // Maximizing a fullscreen window must leave fullscreen first, or the
        // window keeps both flags and the same stranding path above applies
        // (issue #1655).
        //
        // `isMaximized()` alone cannot drive the toggle: on Windows the
        // native maximized flag can be lost while the window still fills
        // the work area, and then every click lands in the maximize branch
        // and changes nothing (issue #1993). The plan's geometric fallback
        // catches that pseudo-maximized state.
        const workArea = workAreaForWindow(target);
        const maximizePlan = planMaximizeToggle({
          isMaximized: target.isMaximized(),
          isFullScreen: isWindowFullScreen(target),
          platform: process.platform,
          bounds: target.getBounds(),
          workArea,
        });
        if (maximizePlan === "unmaximize") {
          target.unmaximize();
        } else if (maximizePlan === "restoreWindowed") {
          // `restoreWindowed` implies a work area, but the types cannot carry
          // that narrowing across the plan value.
          if (!workArea) {
            target.unmaximize();
          } else {
            target.setBounds(
              windowedRestoreBounds({
                workArea,
                lastNormal: state.workPanelLastAppliedBounds,
                minWidth: windowMinWidth,
                minHeight: windowMinHeight,
              }),
            );
          }
        } else {
          if (isWindowFullScreen(target)) {
            setWindowFullScreen(
              target,
              false,
              process.platform === "win32" && target === state.mainWindow,
            );
          }
          target.maximize();
        }
        break;
      case "close":
        target.close();
        break;
    }

    return {
      maximized: !target.isDestroyed() && target.isMaximized(),
      fullScreen: !target.isDestroyed() && isWindowFullScreen(target),
    };
  }

  /** Work area of the display a window is on, or null when it is gone. */
  function workAreaForWindow(target: BrowserWindow) {
    try {
      if (target.isDestroyed()) return null;
      return screen.getDisplayMatching(target.getBounds()).workArea;
    } catch {
      return null;
    }
  }

  function dispatchNativeMenuAction(action: NativeMenuAction) {
    void executeNativeMenuAction(action);
  }


  function applyDeveloperMode(settings?: { developerMode?: unknown } | null) {
    const next = settings?.developerMode === true;
    if (next === state.developerMode) return;
    state.developerMode = next;
    // Leaving developer mode should not strand an open console.
    if (!next && state.mainWindow && !state.mainWindow.isDestroyed()) {
      if (state.mainWindow.webContents.isDevToolsOpened()) {
        state.mainWindow.webContents.closeDevTools();
      }
    }
  }

  const powerError = (kind: string, operation: string, error: unknown) => {
    logger.app("lifecycle", "warn", `power blocker ${kind} ${operation} failed`, {
      data: String(error),
    });
  };
  const displayBlocker = createPowerSaveBlockerController(
    powerSaveBlocker,
    "prevent-display-sleep",
    (operation, error) => powerError("display", operation, error),
  );
  const systemBlocker = createPowerSaveBlockerController(
    powerSaveBlocker,
    "prevent-app-suspension",
    (operation, error) => powerError("system", operation, error),
  );

  function applyPreventScreenSleep(settings?: { preventScreenSleep?: unknown } | null) {
    displayBlocker.setEnabled(settings?.preventScreenSleep === true);
  }

  function applyKeepAwakeWhileRunning(settings?: { keepAwakeWhileRunning?: unknown } | null) {
    systemBlocker.setEnabled(settings?.keepAwakeWhileRunning === true);
  }

  function disposePowerSaveBlockers() {
    displayBlocker.dispose();
    systemBlocker.dispose();
  }

  /**
   * Drive Chromium and macOS native chrome (menus, vibrancy) from the same
   * theme preference the renderer paints. `system` keeps following the OS;
   * an explicit or plugin base locks the native appearance so a dark dock
   * cannot sit on a light Liquid Glass plate (D348). Missing `plugin:` themes
   * fall back to `system`, matching the renderer.
   */

  function applyNativeThemeSource(settings?: { theme?: unknown } | null) {
    const preference = settings?.theme;
    let next: "system" | "light" | "dark" = "system";
    if (isThemeColorScheme(preference)) {
      next = preference;
    } else if (typeof preference === "string" && preference.startsWith("plugin:")) {
      const pluginTheme = plugins.getThemes().find((theme) => theme.id === preference);
      if (pluginTheme?.base === "light" || pluginTheme?.base === "dark") {
        next = pluginTheme.base;
      }
    }
    if (nativeTheme.themeSource === next) return;
    nativeTheme.themeSource = next;
    // Only a translucent window owns a vibrancy material to re-apply; the
    // opaque surface is repainted through the background path instead.
    if (
      process.platform === "darwin" &&
      state.macosWindowTranslucency &&
      state.mainWindow &&
      !state.mainWindow.isDestroyed()
    ) {
      state.mainWindow.setVibrancy("sidebar");
    }
  }

  /**
   * Remember the surface the next main window is created with.
   * `settings.macosWindowTranslucency` cannot take effect on a live window —
   * Electron fixes `transparent` at creation — so a change is persisted and
   * applied on the next launch instead of mutating the current window.
   */
  function applyMacosWindowTranslucency(
    settings?: { macosWindowTranslucency?: unknown } | null,
  ) {
    // Absent means the shipped translucency: the setting is an opt-out for the
    // GPU cost of the material, never an opt-in that changes the default look.
    state.macosWindowTranslucency =
      process.platform === "darwin" && settings?.macosWindowTranslucency !== false;
  }

  /**
   * Apply only the `AppSettings.theme` preference to the host's appearance
   * state. Reused by `applyApplicationMenuSettings` so the full-settings path
   * and the narrow plugin `app.setTheme` path (ADR 0260) agree.
   *
   * Deliberately narrower than `applyApplicationMenuSettings`: theme changes
   * never touch the locale, keybindings, or developer-mode menu state, so a
   * caller that only knows the theme cannot reset those fields by passing a
   * partial settings object.
   */
  function applyAppThemePreference(preference: unknown) {
    appearanceState.appThemePreference = isThemeColorScheme(preference)
      ? preference
      : typeof preference === "string" && preference.startsWith("plugin:")
        ? preference
        : "system";
    applyNativeThemeSource({ theme: preference });
    if (isThemeColorScheme(preference)) {
      appearanceState.pluginPanelTheme = preference;
    } else if (typeof preference === "string" && preference.startsWith("plugin:")) {
      const pluginTheme = plugins.getThemes().find((theme) => theme.id === preference);
      appearanceState.pluginPanelTheme =
        pluginTheme?.base ?? (nativeTheme.shouldUseDarkColors ? "dark" : "light");
    } else {
      appearanceState.pluginPanelTheme = nativeTheme.shouldUseDarkColors ? "dark" : "light";
    }
    // Panels mirror the app's palette/language live; push any change now.
    broadcastAppearance();
  }

  /** Keep native labels and accelerators aligned with persisted app settings. */
  function applyApplicationMenuSettings(settings?: {
    language?: unknown;
    theme?: unknown;
    keybindings?: unknown;
    developerMode?: unknown;
    fontScale?: unknown;
  } | null) {
    const locale =
      typeof settings?.language === "string" &&
      settings.language &&
      settings.language !== "auto"
        ? settings.language
        : app.getLocale();
    if (locale !== appearanceState.updaterLocale) {
      appearanceState.updaterLocale = locale;
      refreshReleaseNotes();
      // Plugin labels are resolved in the host (a plugin ships them per
      // locale), so the change is pushed there before the surfaces re-read.
      // `pluginChanged` is also what makes the Extensions page re-list, so a
      // language switch localizes the rows without a restart (ADR 0160).
      void syncPluginDisplayLocale(getHost(), locale)
        .then(() => sendToRenderer(IPC.event.pluginChanged, { reason: "locale" }))
        // Notifying is best-effort: a window that is already gone must not turn
        // a language change into an unhandled rejection.
        .catch(() => {});
    }
    // One read of the Appearance type scale feeds both consumers: the docked
    // plugin views (as their page zoom) and the `PluginAppearance` payload
    // plugins read. It is stored before the theme push below so a scale-only
    // change still reaches plugins inside that single `appearance:changed`.
    const fontScale = resolveFontScale({ fontScale: settings?.fontScale });
    appearanceState.fontScale = fontScale;
    applyAppThemePreference(settings?.theme);
    // A docked plugin view is its own web page, so the renderer's `--font-scale`
    // cannot reach it. The host repeats the Appearance type scale as that page's
    // zoom, which is what keeps the bundled Browser and Files panels in
    // proportion with the app (D343 / ADR 0180).
    pluginViews.setFontScale(fontScale);
    // Persisted keybindings can still carry the retired window ids (D438); the
    // main process is the only reader when the window never opens, so it folds
    // them itself instead of relying on a renderer write-back.
    const keybindings = migrateKeybindingOverrides(
      settings?.keybindings && typeof settings.keybindings === "object"
        ? (settings.keybindings as KeybindingOverrides)
        : undefined,
    );
    applyPluginLauncherShortcut(keybindings);
    applyToggleWindowShortcut(keybindings);
    const devMode = settings?.developerMode === true;
    const signature = JSON.stringify({ locale, keybindings, devMode });
    if (appState.appliedMenuSettings === signature) return;
    appState.appliedMenuSettings = signature;
    installApplicationMenu({
      locale,
      keybindings,
      developerMode: devMode,
      dispatch: dispatchApplicationMenuCommand,
      dispatchNative: dispatchNativeMenuAction,
    });
    updateTrayMenu(locale);
  }

  /**
   * The appearance the host is currently showing, served to plugin panels and
   * plugin processes through `app.getAppearance`.
   *
   * The resolved `base` mirrors the window-chrome logic in `applyApplicationMenuSettings`:
   * an explicit light/dark preference wins, a `plugin:` preference resolves through
   * the contributed theme registry (falling back to `system` when the theme is gone),
   * and anything else follows the OS. `fontScale` is the Appearance type scale, not
   * the docked page's composed zoom, because plugins use it as a logical factor.
   */
  function resolveAppearance(): PluginAppearance {
    return resolvePluginAppearance({
      themePreference: appearanceState.appThemePreference,
      panelTheme: appearanceState.pluginPanelTheme,
      locale: appearanceState.updaterLocale,
      fontScale: appearanceState.fontScale,
      themes: plugins.getThemes(),
    });
  }

  /**
   * Push the current appearance to every open plugin panel and every loaded
   * plugin process, when it changed. Plugin-owned UI localizes from this
   * payload (ADR 0280).
   */
  function broadcastAppearance(): void {
    const appearance = resolveAppearance();
    const signature = JSON.stringify(appearance);
    if (signature === appearanceState.broadcastAppearanceSignature) return;
    appearanceState.broadcastAppearanceSignature = signature;
    broadcastPluginPanelEvent("appearance:changed", appearance);
    plugins.broadcastEvent("appearance:changed", [appearance]);
  }

  function refreshSystemAppearance(): void {
    if (nativeTheme.themeSource !== "system") return;
    appearanceState.pluginPanelTheme = nativeTheme.shouldUseDarkColors ? "dark" : "light";
    broadcastAppearance();
  }
  nativeTheme.on("updated", refreshSystemAppearance);
  app.once("will-quit", () => nativeTheme.removeListener("updated", refreshSystemAppearance));

  function flushPendingApplicationMenuCommands() {
    const commands = appState.pendingApplicationMenuCommands.splice(0);
    void (async () => {
      for (const command of commands) {
        await deliverApplicationMenuCommand(command);
      }
    })().catch((error) => {
      logger.app("diagnostics", "error", "queued application menu command failed", {
        data: String(error),
      });
    });
  }

  return {
    traySessions,
    applyDevelopmentBranding,
    hasVisibleWindow,
    restoreMainWindow,
    revealMainWindowForUserAction,
    toggleMainWindow,
    updateTrayMenu,
    createTray,
    resetMenuRendererReady,
    markMenuRendererReady,
    waitForMenuRenderer,
    createWindowForLifecycle,
    ensureWindow,
    deliverApplicationMenuCommand,
    dispatchApplicationMenuCommand,
    executeNativeMenuAction,
    dispatchNativeMenuAction,
    applyDeveloperMode,
    applyMacosWindowTranslucency,
    applyPreventScreenSleep,
    applyKeepAwakeWhileRunning,
    disposePowerSaveBlockers,
    applyNativeThemeSource,
    applyAppThemePreference,
    applyApplicationMenuSettings,
    resolveAppearance,
    broadcastAppearance,
    flushPendingApplicationMenuCommands,
  };
}
