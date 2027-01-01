/**
 * Isolated Electron main-process harness for `ui/newTask` (E2E-PLUGIN-ui-newTask-native-command).
 *
 * Bundled by `scripts/e2e-plugin-ui-new-task.mjs` and launched in a throwaway
 * Electron profile. It constructs the production `createApplicationLifecycle`
 * over a real `BrowserWindow` and wires the production `createUiControlInvoker`
 * to its real `deliverApplicationMenuCommand`, so the native menu command
 * crosses real IPC to the production preload and renderer. Every IPC invoke
 * channel and every main-to-renderer send is recorded; the runner asserts the
 * observations printed as `UI_NEW_TASK_RESULT`.
 */
import { app, BrowserWindow, ipcMain } from "electron";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { IPC, PROTOCOL_VERSION } from "@pi-desktop/shared/protocol";
import { createApplicationLifecycle } from "../../apps/desktop/electron/main/bootstrap/app-lifecycle";
import * as uiControl from "../../apps/desktop/electron/main/ui-control";

const { createUiControlInvoker } = uiControl;
// Read the bounded deadline without a hard import so this harness can still run
// against a revision that predates it and fail on behavior instead of bundling.
const UI_NEW_TASK_TIMEOUT_MS = (
  uiControl as unknown as { UI_NEW_TASK_TIMEOUT_MS?: number }
).UI_NEW_TASK_TIMEOUT_MS;

const dir = __dirname;
app.setPath("userData", join(dir, "profile"));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function stubData(name: string): unknown {
  switch (name) {
    case "appGetVersion":
      return { protocolVersion: PROTOCOL_VERSION, appVersion: "0.0.0" };
    case "appHealth":
      return { ok: true };
    case "appGetOnboarding":
      return { completed: true };
    case "appGetProject":
      return {
        workspace: null,
        project: null,
        projects: [],
        activeProjectPath: null,
        openProjects: [],
        openProjectPaths: [],
      };
    case "providersList":
      return { providers: [] };
    case "sessionList":
      return { sessions: [], requestTurnIds: {}, runningSessionIds: [] };
    case "pluginList":
      return { plugins: [] };
    case "pluginThemes":
      return [];
    case "pluginViews":
      return [];
    case "notificationsList":
      return { notifications: [], unreadCount: 0 };
    case "plansPending":
      return { plans: [] };
    case "expertsList":
      return { experts: [] };
    case "projectList":
      return { projects: [], groups: [] };
    case "browserGetPages":
      return [];
    case "sidebarPreferencesGet":
      return null;
    case "modesCatalog":
      return { directory: "/tmp", modes: [] };
    case "settingsGet":
      return {};
    case "appGetSettings":
      return {};
    case "agentQueueList":
      return { items: [] };
    case "menuRendererReady":
      return { ready: true };
    case "windowSetWorkPanelReservation":
      return { requested: 0, reserved: 0 };
    case "windowSetBackgroundColor":
      return { ok: true };
    case "traySetSessionPreferences":
      return { ok: true };
    case "sidebarPreferencesSet":
      return { ok: true };
    default:
      return {};
  }
}

app
  .whenReady()
  .then(async () => {
    const invoked: string[] = [];
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const focusEvents: string[] = [];
    let rendererReadyAllowed = false;
    let lifecycle: ReturnType<typeof createApplicationLifecycle>;

    const win = new BrowserWindow({
      show: false,
      width: 1000,
      height: 760,
      webPreferences: {
        preload: join(dir, "preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
    win.on("focus", () => focusEvents.push("focus"));

    for (const [name, channel] of Object.entries(IPC.invoke)) {
      ipcMain.handle(channel, () => {
        invoked.push(channel);
        if (name === "menuRendererReady" && rendererReadyAllowed && lifecycle) {
          lifecycle.markMenuRendererReady(win);
        }
        return { ok: true, data: stubData(name) };
      });
    }

    const state = {
      quitting: false,
      mainWindow: win,
      menuRendererReadyGate: null,
    };
    const appState = {
      windowCreationPromise: null,
      applicationBooted: true,
      pendingApplicationMenuCommands: [],
      appliedMenuSettings: null,
    };
    lifecycle = createApplicationLifecycle({
      state,
      appState,
      appearanceState: {
        updaterLocale: "en",
        pluginPanelTheme: "light",
        appThemePreference: "system",
        fontScale: 1,
        broadcastAppearanceSignature: "",
      },
      dataDir: join(dir, "profile"),
      isDevelopmentBuild: false,
      windowsAllowedToClose: new WeakSet(),
      windowMinWidth: 900,
      windowMinHeight: 600,
      windowBoundsSettleMs: 0,
      workPanelNativeResizeSettleMs: 0,
      applyWorkPanelReservation: () => ({}),
      markWorkPanelChatResizeActive: () => {},
      workPanelMinimumWindowWidth: () => 900,
      observedWorkPanelBaseBounds: () => null,
      classifyDisplayTransition: () => ({}),
      sendToRenderer: (channel: string, payload: unknown) => {
        sent.push({ channel, payload });
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send(channel, payload);
        }
      },
      safeOpenExternal: async () => {},
      showPluginLauncher: async () => {},
      askCloseBehavior: async () => "quit",
      applyCloseBehavior: () => {},
      browserHost: {} as never,
      pluginViews: {} as never,
      plugins: {} as never,
      logger: { app: () => {} } as never,
      refreshReleaseNotes: () => {},
      applyPluginLauncherShortcut: () => {},
      applyToggleWindowShortcut: () => {},
      broadcastPluginPanelEvent: () => {},
      getHost: () => null,
      getRunningSessionIds: () => [],
    });

    lifecycle.resetMenuRendererReady(win);
    rendererReadyAllowed = true;
    await win.loadFile(join(dir, "index.html"));

    let mounted = false;
    for (let attempt = 0; attempt < 150; attempt += 1) {
      try {
        mounted = await win.webContents.executeJavaScript(
          "Boolean(globalThis.__uiNewTaskProbe)",
        );
      } catch {
        mounted = false;
      }
      if (mounted) break;
      await wait(100);
    }
    const probeState = () =>
      win.webContents.executeJavaScript("globalThis.__uiNewTaskProbe.state()");
    const results: Record<string, unknown> = {
      mounted,
      uiNewTaskTimeoutMs: UI_NEW_TASK_TIMEOUT_MS,
      protocolVersion: PROTOCOL_VERSION,
      menuChannel: IPC.event.menuCommand,
    };

    const invoker = createUiControlInvoker(
      (options) => lifecycle.deliverApplicationMenuCommand("newTask", options),
      { timeoutMs: 250 },
    );
    const caller = {
      operation: "ui/newTask",
      args: [],
      source: "plugin",
      pluginContext: { pluginId: "demo.pet" },
      userGesture: true,
    };
    const invokeOutcome = (input: Record<string, unknown>) =>
      invoker(input as never).then(
        (value) => ({ ok: true, value }),
        (error: { code?: string; message?: string }) => ({
          ok: false,
          code: error?.code,
          message: error?.message,
        }),
      );

    // A: renderer-ready gate never opens inside the deadline -> timeout, no late delivery or focus.
    lifecycle.resetMenuRendererReady(win);
    rendererReadyAllowed = false;
    const probeBeforeA = await probeState();
    const sentBeforeA = sent.length;
    const focusBeforeA = focusEvents.length;
    const timeoutOutcome = await invokeOutcome(caller);
    await wait(120);
    const afterTimeout = {
      outcome: timeoutOutcome,
      probe: await probeState(),
      visible: win.isVisible(),
      minimized: win.isMinimized(),
      sentDelta: sent.length - sentBeforeA,
      focusDelta: focusEvents.length - focusBeforeA,
    };
    rendererReadyAllowed = true;
    lifecycle.markMenuRendererReady(win);
    await wait(300);
    const afterLateReady = {
      probe: await probeState(),
      visible: win.isVisible(),
      minimized: win.isMinimized(),
      sentDelta: sent.length - sentBeforeA,
      focusDelta: focusEvents.length - focusBeforeA,
    };
    results.renderReadyTimeout = {
      before: probeBeforeA,
      afterTimeout,
      afterLateReady,
    };

    // B: background calls without a trusted user gesture are refused and stay focus-neutral.
    const sentBeforeB = sent.length;
    const focusBeforeB = focusEvents.length;
    const deniedNoGesture = await invokeOutcome({
      operation: "ui/newTask",
      args: [],
      source: "plugin",
      pluginContext: { pluginId: "demo.pet" },
    });
    const deniedFalseGesture = await invokeOutcome({ ...caller, userGesture: false });
    await wait(120);
    results.backgroundRefused = {
      noGesture: deniedNoGesture,
      falseGesture: deniedFalseGesture,
      probe: await probeState(),
      visible: win.isVisible(),
      minimized: win.isMinimized(),
      sentDelta: sent.length - sentBeforeB,
      focusDelta: focusEvents.length - focusBeforeB,
    };

    // C: one explicit click restores/shows/focuses the real window and opens the native blank task.
    win.show();
    win.minimize();
    for (let attempt = 0; attempt < 20 && !win.isMinimized(); attempt += 1) {
      await wait(50);
    }
    await win.webContents.executeJavaScript("globalThis.__uiNewTaskProbe.focusOutside()");
    const beforeC = await probeState();
    const sentBeforeC = sent.length;
    const invokedBeforeC = invoked.length;
    const focusBeforeC = focusEvents.length;
    const click = await invokeOutcome(caller);
    await wait(700);
    const afterC = await probeState();
    results.explicitClick = {
      outcome: click,
      before: beforeC,
      after: afterC,
      visible: win.isVisible(),
      minimized: win.isMinimized(),
      focusDelta: focusEvents.length - focusBeforeC,
      sent: sent.slice(sentBeforeC),
      invokedAfterClick: invoked.slice(invokedBeforeC),
    };

    // D: a repeated explicit click delivers the native command again.
    const sentBeforeD = sent.length;
    const secondClick = await invokeOutcome(caller);
    await wait(500);
    results.repeatedClick = {
      outcome: secondClick,
      probe: await probeState(),
      sentDelta: sent.length - sentBeforeD,
    };

    // Isolated profile must stay free of durable session/message databases.
    results.profileDatabases = readdirSync(app.getPath("userData"), { recursive: true })
      .map(String)
      .filter((file) => /\.(sqlite|sqlite3|db)$/i.test(file));
    results.sentChannels = sent.map((entry) => entry.channel);
    results.invokedChannels = [...new Set(invoked)];
    console.log("UI_NEW_TASK_RESULT " + JSON.stringify(results));
    app.exit(0);
  })
  .catch((error) => {
    console.error("HARNESS_ERROR", error?.stack ?? String(error));
    app.exit(1);
  });
