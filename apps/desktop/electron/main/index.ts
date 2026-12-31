import { tapRendererEvent } from "./racp-host/tap";
import { createAsyncContinuationServices } from "./runtime/subagent-continuations";
import {
  app,
  BrowserWindow,
  ipcMain,
  powerMonitor,
  session,
} from "electron";
import { join } from "node:path";
import {
  createDefaultLocalAppDeps,
  createLocalAppCatalog,
  type LocalAppCatalog,
} from "./local-apps";
import {
  applyNetworkProxyFromAppSettings,
  currentNetworkProxy,
  disposeSystemProxyRelay,
  ensureSystemProxyRelay,
  testNetworkProxy,
} from "./network-proxy";
import { installInsecureEndpointNotice } from "./network-notice";
import {
  APP_VERSION,
  IPC,
  IPC_WHITELIST,
  isActiveInProject,
  type ActivationScope,
  type AgentEventEnvelope,
  type CloseBehavior,
  type ComputerGrantView,
  type KeybindingOverrides,
  type PlanExecutionFinishStatus,
} from "@pi-desktop/shared";
import { AgentExtensionBridge } from "./agent-extensions";
import {
  knownProjectGroups,
  pluginWorkspaceInfo,
  refreshProjectGroups,
} from "./workspace-roots";
import { PersistenceOutbox } from "./persistence-outbox";
import { Logger } from "./logger";
import { describeError, installMainProcessErrorHandlers } from "./main-process-errors";
import {
  ModelsDevCatalog,
  catalogModelConfigFor,
} from "./models-dev-catalog";
import { VendorOAuth } from "./oauth";
import { AppUpdaterController } from "./updater";
import {
  WINDOW_MIN_HEIGHT,
  WINDOW_MIN_WIDTH,
  type WorkPanelReservationState,
} from "./work-panel-window";
import { InflightCheckpointer } from "@pi-desktop/host-runtime";
import { withGitBranch } from "./workspace-git";
import { hasSingleInstanceLock, isDevelopmentBuild } from "./installation";
import { getStorageBootstrap } from "./storage/bootstrap";
import { createPlanUiProbe } from "./plan-ui-probe";
import { registerIpcHandlers } from "./ipc/register";
import { createVoiceService } from "./voice-service";
import { MicrophoneLeaseRegistry } from "./live-voice/microphone-lease";
import { createLiveCallService } from "./live-voice/runtime";
import { createLiveVoiceWidget } from "./live-voice/widget-window";
import { LiveRemoteCallers } from "./live-voice/remote-callers";
import { getActiveRemoteHostsBoot } from "./bootstrap/remote-hosts";
import { installLiveMicrophonePermissionHandlers } from "./live-voice/microphone-permissions";
import { MainProcessState } from "./bootstrap/main-state";
import { registerApplicationActivation } from "./bootstrap/app-activation";
import { createHostRuntime } from "./runtime/host";
import { createSidecarRuntime } from "./runtime/sidecar";
import { createForegroundCacheWarming } from "./runtime/foreground-cache-warming";
import { createComputerCursorOverlay } from "./computer-use/cursor-overlay";
import { createEventPersistence } from "./runtime/event-persistence";
import { createPlanRuntime } from "./runtime/plans";
import { createModeServices } from "./runtime/mode-services";
import { createExpertServices, type ExpertServices } from "./experts";
import { GOAL_RESUME_CONTENT, createGoalResumptions } from "./runtime/goal-resumptions";
import { createRuntimeLifecycle } from "./runtime/lifecycle";
import {
  createProviderCatalogRuntime,
} from "./runtime/provider-catalog";
import { createSessionLaunchRuntime } from "./runtime/session-launch";
import { createModeSkillRuntime } from "./runtime/mode-skills";
import { createSessionCoordination } from "./runtime/session-coordination";
import { createScheduledRuntime } from "./runtime/scheduled";
import { createDesktopServices } from "./services/desktop-services";
import { createPluginServices } from "./services/plugin-services";
import type { ComposerSuggestionAnswer } from "./services/composer-suggestion";
import { wirePluginThemeRuntimeServices } from "./plugin-theme-services";
import { createSessionCollaborationService } from "./services/session-collaboration";
import { createApplicationLifecycle } from "./bootstrap/app-lifecycle";
import { registerApplicationStartup } from "./bootstrap/startup";
import { prewarmBuiltinViews } from "./builtin-view-warmup";
import { createLauncher } from "./bootstrap/launcher";
import { createWorkPanelRuntime } from "./bootstrap/work-panel";
import { createCloseBehaviorRuntime } from "./bootstrap/close-behavior";
import { registerShutdownHandlers } from "./bootstrap/shutdown";
import { stripWinLongPrefix } from "./path-utils";
import { sendToLiveRenderer } from "./renderer-send";

// Native resize streams can pause briefly while the pointer crosses a display
// scale boundary. Keep recovery out of that gesture and only run it after the
// bounds have been stable for one short interaction window.
const WINDOW_BOUNDS_SETTLE_MS = 300;
const WORK_PANEL_NATIVE_RESIZE_SETTLE_MS = 180;
const WORK_PANEL_CHAT_RESIZE_SETTLE_MS = WINDOW_BOUNDS_SETTLE_MS + 120;

const mainState = new MainProcessState();
const {
  launcherState,
  windowLifecycleState,
  runtimeState,
  applicationLifecycleState,
  applicationAppearanceState,
  planRuntimeState,
  startupState,
  shutdownState,
  windowsAllowedToClose,
} = mainState;

const getHost = () => mainState.host;
const getMainWindow = () => mainState.mainWindow;
const getSidecar = () => mainState.sidecar;
const foregroundCacheWarming = createForegroundCacheWarming({ getMainWindow, getSidecar });

let applicationLifecycle: ReturnType<typeof createApplicationLifecycle> | null = null;
let launcherRuntime: ReturnType<typeof createLauncher> | null = null;
let closeBehaviorRuntime: ReturnType<typeof createCloseBehaviorRuntime> | null = null;
const showPluginLauncherForLifecycle = (): Promise<void> => {
  if (!launcherRuntime) {
    return Promise.reject(new Error("launcher is not initialized"));
  }
  return launcherRuntime.showPluginLauncher();
};
const applyPluginLauncherShortcutForLifecycle = (
  keybindings?: KeybindingOverrides,
) => {
  launcherRuntime?.applyPluginLauncherShortcut(keybindings);
};
const applyToggleWindowShortcutForLifecycle = (
  keybindings?: KeybindingOverrides,
) => {
  launcherRuntime?.applyToggleWindowShortcut(keybindings);
};
const applyCloseBehaviorForLifecycle = (next: CloseBehavior) => {
  if (!closeBehaviorRuntime) {
    throw new Error("close behavior runtime is not initialized");
  }
  closeBehaviorRuntime.applyCloseBehavior(next);
};
const askCloseBehaviorForLifecycle = (
  window: BrowserWindow,
): Promise<CloseBehavior | null> => {
  if (!closeBehaviorRuntime) {
    return Promise.reject(new Error("close behavior runtime is not initialized"));
  }
  return closeBehaviorRuntime.askCloseBehavior(window);
};

const workPanelRuntime = createWorkPanelRuntime({
  state: windowLifecycleState,
  windowMinWidth: WINDOW_MIN_WIDTH,
  chatResizeSettleMs: WORK_PANEL_CHAT_RESIZE_SETTLE_MS,
});
const {
  workPanelMinimumWindowWidth,
  observedWorkPanelBaseBounds,
  markWorkPanelChatResizeActive,
  classifyDisplayTransition,
  applyWorkPanelReservation,
} = workPanelRuntime;

const desktopServices = createDesktopServices({
  getLogger: () => logger,
  getMainWindow,
});
const {
  clipboardHistory,
  getPluginNotificationPermission,
  requestPluginNotificationPermission,
  showPluginNativeNotification,
  recordPastedClipboardFiles,
  safeOpenExternal,
} = desktopServices;

const storage = getStorageBootstrap();
const dataDir = storage.preferences.roots.data;
// The plugin runtime resolves this root from the environment rather than taking
// it as a parameter, and a profile split across two directories is the
// divergence D236 closes.
process.env.PI_DESKTOP_DATA_DIR = dataDir;

// Agent extensions (D387/D388, ADR 0214): plugins contribute the modules,
// the sidecar loads them; this bridge carries commands, diagnostics, and
// prompts between the two.
const agentExtensions = new AgentExtensionBridge({
  hasRenderer: () =>
    !!mainState.mainWindow &&
    !mainState.mainWindow.isDestroyed() &&
    !mainState.mainWindow.webContents.isDestroyed(),
  onChanged: () => sendToRenderer(IPC.event.pluginChanged, { reason: "agentExtensions" }),
  onPrompt: (prompt) => {
    logger.app("plugin", "info", "extension prompt", {
      sessionId: prompt.sessionId,
      data: { promptId: prompt.promptId, kind: prompt.request.kind, extensionId: prompt.extensionId },
    });
    sendToRenderer(IPC.event.extensionsUiPrompt, prompt);
  },
  onToast: (message) => sendToRenderer(IPC.event.toast, { message }),
  onStatus: (event) => sendToRenderer(IPC.event.extensionsStatus, event),
});

const logger = new Logger(
  dataDir,
  isDevelopmentBuild ? "debug" : "info",
  { mirrorConsole: isDevelopmentBuild },
);
installMainProcessErrorHandlers({
  emit: (record) => {
    logger.app("runtime", "error", record.message, {
      code: record.code,
      data: { recoverable: record.recoverable, detail: record.detail },
    });
  },
});

const persistenceOutbox = new PersistenceOutbox(dataDir, (level, message, data) => {
  logger.app("persistence", level, message, { data });
}, {
  onSteeringAppendSettled: (sessionId) => {
    void mainState.agentHostBridge?.retryPendingQueueAttachment(sessionId).catch((error: unknown) => {
      logger.app("runtime", "warn", "queue reconciliation after transcript append failed", { data: String(error) });
    });
  },
});
const steeringReplies = new Set<string>();
const scheduledRuntime = createScheduledRuntime({
  dataDir,
  getHost,
  logger,
});
const { importLegacyScheduled } = scheduledRuntime;
// The reply currently streaming in each session, checkpointed to host-core so
// a quit or crash mid-reply keeps the text the user already saw (D299). A
// checkpoint is a best-effort write against a live host; the outbox is not
// involved because a stale checkpoint must never be replayed after the final
// row.
const inflightCheckpointer = new InflightCheckpointer(async (checkpoint) => {
  if (!mainState.host || !mainState.host.isAvailable()) return;
  await mainState.host.call(
    "session.saveInflightMessage",
    {
      sessionId: checkpoint.sessionId,
      turnId: checkpoint.turnId,
      message: checkpoint.message,
    },
    5_000,
  );
});

const updater = new AppUpdaterController({
  logger,
  send: sendToRenderer,
  currentVersion: APP_VERSION,
  isPackaged: !isDevelopmentBuild,
  getLocale: () => mainState.updaterLocale,
  readUpdateSettings: async () => {
    const host = getHost();
    if (!host?.isAvailable()) throw new Error("host unavailable");
    return host.call<{
      updatePreference?: unknown;
      updateChannel?: unknown;
      lastNotifiedUpdateVersion?: unknown;
    }>("settings.get");
  },
  persistLastNotifiedVersion: async (version) => {
    const host = getHost();
    if (!host?.isAvailable()) throw new Error("host unavailable");
    await host.call("settings.set", { lastNotifiedUpdateVersion: version });
  },
  persistDismissedVersion: async (version) => {
    const host = getHost();
    if (!host?.isAvailable()) throw new Error("host unavailable");
    await host.call("settings.set", { updateDismissedVersion: version });
  },
});

/**
 * Vendor-account logins. Holds the pi-ai credential plumbing so tokens stay in
 * this process; the renderer sees progress events and the sidecar sees only
 * resolved request auth.
 */
const modelsDevCatalog = new ModelsDevCatalog({
  catalogPath: app.isPackaged
    ? join(process.resourcesPath, "models.dev", "api.json")
    : join(app.getAppPath(), "resources", "models.dev", "api.json"),
});

const vendorOAuth = new VendorOAuth({
  call: <T,>(method: string, params?: unknown): Promise<T> => {
    const currentHost = getHost();
    if (!currentHost) throw new Error("host unavailable");
    return currentHost.call<T>(method, params);
  },
  emit: (event) => sendToRenderer(IPC.event.providersOauth, event),
  openExternal: async (url) => {
    await safeOpenExternal(url);
  },
  getPluginOAuthBridge: () => pluginServices.plugins,
  log: (level, message, data) => logger.app("provider", level, message, { data }),
  onAccountModels: (id, models) => modelsDevCatalog.setAccountModels(id, models),
  onAccountRemoved: (id) => modelsDevCatalog.deleteAccount(id),
  modelConfigFor: async ({ providerId, vendorKey, option }) => {
    await modelsDevCatalog.ensureLoaded();
    return catalogModelConfigFor(modelsDevCatalog, {
      providerId,
      vendorKey,
      baseUrl: option.baseUrl,
      apiStyle: option.apiStyle,
      modelId: option.modelId,
    });
  },
});

let sessionLaunchRuntime: ReturnType<typeof createSessionLaunchRuntime> | null = null;
const pluginServices = createPluginServices({
  dataDir,
  logger,
  pluginActiveInProject,
  getMainWindow,
  getHost,
  invalidateCacheWarming: async (sessionId) => {
    await getSidecar()?.call("agent.invalidateCacheWarming", sessionId ? { sessionId } : { all: true })
      .catch(() => undefined);
  },
  sendToRenderer,
  safeOpenExternal,
  stripWinLongPrefix,
  clipboardHistory,
  getPluginNotificationPermission,
  requestPluginNotificationPermission,
  showPluginNativeNotification,
  getUpdaterLocale: () => mainState.updaterLocale,
  getPluginPanelTheme: () => mainState.pluginPanelTheme,
  getAppearance: () => {
    if (!applicationLifecycle) {
      throw new Error("application lifecycle is not initialized");
    }
    return applicationLifecycle.resolveAppearance();
  },
  getWorkspacePath: currentWorkspacePath,
  resolveSessionModel: (...args) => createdSessionLaunchRuntime.resolveSessionModel(...args),
  resolveAgentRuntimeLaunch: (...args) => {
    if (!sessionLaunchRuntime) {
      throw new Error("session launch runtime is not initialized");
    }
    return (
      sessionLaunchRuntime.resolveAgentRuntimeLaunch as (
        ...args: any[]
      ) => Promise<any>
    )(...args);
  },
  /**
   * The live turn of one session, read through the one map that owns turn
   * identity. Bound lazily because `activeTurns` is declared below, next to the
   * coordination instance that reads it too.
   */
  getActiveTurn: (sessionId) => activeTurns.get(sessionId) ?? null,
  isTurnDispatchable: (sessionId, turnId) => isTurnDispatchable(sessionId, turnId),
  /** The same scope lookup every plugin view IPC consults. */
  isPluginActiveInProject: (pluginId) => pluginActiveInProject(pluginId, currentWorkspacePath()),
  vendorOAuth,
});
const {
  plugins, userMcp,
  mcpOAuth,
  pluginScopes,
  sessionProjects,
  pluginPanels,
  pluginViews,
  browserHost,
  announceTurnEnded,
  observePersistedUserMessage,
  speech,
} = pluginServices;

const providerCatalogRuntime = createProviderCatalogRuntime({
  getHost,
  modelsDevCatalog,
});
const {
  bindingForModel,
  effectiveSubagentModelConfig,
  enrichProvider,
  enrichProviderList,
  sessionCapabilityContext,
  enrichSession,
  normalizeSettings,
  validateSettingsWrite,
  normalizeThinkingLevel,
  listRuntimeProviders,
} = providerCatalogRuntime;

const createdSessionLaunchRuntime = createSessionLaunchRuntime({
  getModeCatalog: () => modeServices.catalog,
  getExpertServices: () => expertServices,
  runtimeState,
  logger,
  userMcp,
  plugins,
  sessionProjects,
  dataDir,
  vendorOAuth,
  modelsDevCatalog,
  getWorkspacePath: currentWorkspacePath,
  pluginActiveInProject,
  bindingForModel,
  effectiveSubagentModelConfig,
  normalizeThinkingLevel,
  onLiveContextWindow: (providerId, modelId, contextWindow, metadata) =>
    sendToRenderer(IPC.event.providerContextChanged, {
      providerId,
      modelId,
      contextWindow,
      ...(metadata ?? {}),
    }),
});
sessionLaunchRuntime = createdSessionLaunchRuntime;
const {
  refreshUserMcp,
  activeUserSkills,
  activeUserSubagentDocuments,
  disabledBuiltinSubagents,
  disabledBuiltinSkills,
  runtimeDisabledBuiltinSkills,
  loadUserSkillBody,
  resolveEffectiveCommandShell,
  resolveAgentRuntimeLaunch,
} = createdSessionLaunchRuntime;

/**
 * Refresh the cached plugin scopes from a `plugins.list` payload.
 *
 * Anything that changes a scope goes through host-core, so every read of the
 * list is also the moment to re-learn them.
 */
function rememberPluginScopes(list: Array<{ id?: string; scope?: ActivationScope }>): void {
  pluginScopes.clear();
  for (const plugin of list) {
    if (typeof plugin?.id === "string" && plugin.scope) {
      pluginScopes.set(plugin.id, plugin.scope);
    }
  }
}

/**
 * Whether a loaded plugin's contributions apply to `projectPath`.
 *
 * `enabled` is already implied — a disabled plugin is never loaded into the
 * runtime — so only the scope is consulted here. A plugin with no cached scope
 * counts as global, which is what every plugin installed before scopes existed
 * was.
 */
function pluginActiveInProject(pluginId: string, projectPath: string | null | undefined): boolean {
  const scope = pluginScopes.get(pluginId);
  if (!scope) return true;
  return isActiveInProject({ enabled: true, scope }, projectPath);
}

/**
 * The workspace the window is showing, from the cache Main keeps in sync with
 * every `workspace.get` / open-folder result. Synchronous on purpose: scope
 * filtering runs inside IPC handlers that must not await the host.
 */
function currentWorkspacePath(): string | null {
  return (globalThis as { __piWorkspacePath?: string | null }).__piWorkspacePath ?? null;
}

/** Push a panel event to detached windows and docked views. */
function broadcastPluginPanelEvent(event: string, payload: unknown): void {
  pluginPanels.broadcast(event, payload);
  pluginViews.broadcast(event, payload);
}

function setCurrentWorkspacePath(path: string | null): void {
  const previous = currentWorkspacePath();
  (globalThis as { __piWorkspacePath?: string | null }).__piWorkspacePath = path;
  if (previous === path) return;
  const payload = pluginWorkspaceInfo(path);
  broadcastPluginPanelEvent("workspace:changed", payload);
  plugins.broadcastEvent("workspace:changed", [payload]);
  // The group snapshot starts cold, so this first push can only carry the bare
  // workspace. Fetch the project's folders once and repeat it, so a plugin that
  // was already open sees them without waiting for the next switch; every later
  // switch finds the snapshot warm and broadcasts exactly once (ADR 0263).
  if (knownProjectGroups() === null) {
    void refreshProjectGroups(mainState.host).then((changed) => {
      if (!changed) return;
      const enriched = pluginWorkspaceInfo(currentWorkspacePath());
      broadcastPluginPanelEvent("workspace:changed", enriched);
      plugins.broadcastEvent("workspace:changed", [enriched]);
    });
  }
}

/** Pull the user's MCP server records from host-core into the local runtime. */
function sendToRenderer(channel: string, payload: unknown) {
  applicationLifecycle?.traySessions.observeEvent(channel, payload);
  tapRendererEvent(channel, payload);
  if (channel === IPC.event.pluginChanged) {
    applicationLifecycle?.applyNativeThemeSource({
      theme: applicationAppearanceState.appThemePreference,
    });
    foregroundCacheWarming.notePluginChanged(payload);
  }
  if (!IPC_WHITELIST.has(channel)) return;
  // Skip sending when the renderer has crashed or its mainFrame is already
  // disposed; Electron's WebFrameMain.send logs an internal error to stderr
  // even when wrapped in try/catch.
  sendToLiveRenderer(mainState.mainWindow, channel, payload);

}

installInsecureEndpointNotice(sendToRenderer);

applicationLifecycle = createApplicationLifecycle({
  getRunningSessionIds: () => activeTurns.keys(),
  state: windowLifecycleState,
  appState: applicationLifecycleState,
  appearanceState: applicationAppearanceState,
  dataDir,
  isDevelopmentBuild,
  windowsAllowedToClose,
  windowMinWidth: WINDOW_MIN_WIDTH,
  windowMinHeight: WINDOW_MIN_HEIGHT,
  windowBoundsSettleMs: WINDOW_BOUNDS_SETTLE_MS,
  workPanelNativeResizeSettleMs: WORK_PANEL_NATIVE_RESIZE_SETTLE_MS,
  applyWorkPanelReservation,
  markWorkPanelChatResizeActive,
  workPanelMinimumWindowWidth,
  observedWorkPanelBaseBounds,
  classifyDisplayTransition,
  sendToRenderer,
  safeOpenExternal,
  showPluginLauncher: showPluginLauncherForLifecycle,
  askCloseBehavior: askCloseBehaviorForLifecycle,
  applyCloseBehavior: applyCloseBehaviorForLifecycle,
  browserHost,
  pluginViews,
  plugins,
  logger,
  refreshReleaseNotes: () => updater.refreshReleaseNotes(),
  applyPluginLauncherShortcut: applyPluginLauncherShortcutForLifecycle,
  applyToggleWindowShortcut: applyToggleWindowShortcutForLifecycle,
  broadcastPluginPanelEvent,
  getHost,
});
const {
  applyDevelopmentBranding,
  hasVisibleWindow,
  restoreMainWindow,
  toggleMainWindow,
  createTray,
  markMenuRendererReady,
  ensureWindow,
  revealMainWindowForUserAction,
  dispatchApplicationMenuCommand,
  executeNativeMenuAction,
  dispatchNativeMenuAction,
  applyDeveloperMode,
  applyMacosWindowTranslucency,
  applyPreventScreenSleep,
  applyKeepAwakeWhileRunning,
  disposePowerSaveBlockers,
  applyApplicationMenuSettings,
  applyAppThemePreference,
  broadcastAppearance,
  flushPendingApplicationMenuCommands,
} = applicationLifecycle;

wirePluginThemeRuntimeServices({
  plugins, getHost,
  appearance: applicationAppearanceState,
  sendToRenderer,
  applyAppThemePreference,
  broadcastAppearance,
});

closeBehaviorRuntime = createCloseBehaviorRuntime({
  state: windowLifecycleState,
  dataDir,
  getLocale: () => mainState.updaterLocale,
  createTray,
  logger,
});
const {
  applyCloseBehavior,
  confirmQuitDialog,
  markLifecycleDialogRendererReady,
  respondLifecycleDialog,
} = closeBehaviorRuntime;

const createdLauncher = createLauncher({
  state: windowLifecycleState,
  launcherState,
  appState: applicationLifecycleState,
  getHost,
  logger,
  safeOpenExternal,
  toggleMainWindow,
  dataDir,
});
launcherRuntime = createdLauncher;
const {
  prewarmPluginLauncher,
  togglePluginLauncher,
  applyPluginLauncherShortcut,
  applyToggleWindowShortcut,
} = createdLauncher;

/** sessionId → open host turn id, for turn bookkeeping across agent events. */
const activeTurns = new Map<string, string>();
/** Host-verified completion turns whose first settled reply may be silent. */
const completionNoticeTurns = new Set<string>();
/** Plan submission turns end without a task-complete notification. */
const planSubmissionTurnIds = new Set<string>();
/** sessionId → host execution id for an approved plan currently dispatched. */
const approvedExecutionIdsBySession = new Map<string, string>();
/** executionId → durable execution turn identity. */
const approvedExecutionTurns = new Map<
  string,
  { sessionId: string; turnId: string }
>();
/** Claimed executions remain tracked even before their durable turn exists. */
const claimedExecutionSessions = new Map<string, string>();
/** Click/start deduplication for approved plan execution. */
const dispatchingApprovedExecutions = new Set<string>();
const startedApprovedExecutions = new Set<string>();
const finishedApprovedExecutions = new Set<string>();
const pendingExecutionFinishes = new Map<
  string,
  { status: PlanExecutionFinishStatus; errorCode?: string }
>();
const inFlightExecutionFinishes = new Set<string>();
/** sessionId → turnId → scheduled task_run id awaiting completion. */
const scheduledRunsBySession = new Map<string, Map<string, string>>();
/** Preserve tool metadata until the result is persisted at tool_end. Subagent
 * calls also carry their attribution, which is what lets a permission request
 * name the delegate that asked (ADR 0062). */
const activeToolCalls = new Map<
  string,
  {
    toolName: string;
    args: unknown;
    createdAt: string;
    turnId?: string;
    parentToolCallId?: string;
    agentName?: string;
  }
>();

const sessionCoordination = createSessionCoordination({
  activeTurns,
  getMainWindow,
  getViewingSessionId: () => mainState.notificationViewingSessionId,
  /**
   * Plugin surfaces follow turn starts from here, so a selected session that
   * begins running is reported with the durable turn id instead of being
   * inferred from the previous turn's end.
   */
  onTurnStarted: (sessionId: string, turnId: string) => {
    foregroundCacheWarming.noteTurnStarted(sessionId);
    pluginServices.pluginSession.noteTurnStarted(sessionId, turnId);
    // A new turn owns the composer now, so a suggestion about the previous one
    // stops being shown and stops being showable (ADR 0333).
    pluginServices.composerSuggestion.noteTurnStarted(sessionId, turnId);
    pluginServices.announceObservedSession("session:turnStarted", { sessionId, turnId });
  },
});
const {
  activeTurnUsages,
  acquireSessionOperation,
  addActiveTurnUsage,
  activeToolCallKey,
  planSubmissionTurnKey,
  recordTurnStart,
  lockAbortReason,
  isTurnDispatchable,
  isSessionBusy,
  isStaleTerminalEvent,
} = sessionCoordination;

/**
 * Applies a close-behavior choice. The tray icon is owned by D216 and stays
 * resident on every platform, so switching to "quit" must not destroy it —
 * minimize-to-tray still needs it to bring the window back.
 */
let runtimeLifecycle: ReturnType<typeof createRuntimeLifecycle> | null = null;
const superviseRestart = (kind: "host" | "sidecar"): Promise<void> => {
  if (!runtimeLifecycle) {
    return Promise.reject(new Error("runtime lifecycle is not initialized"));
  }
  return runtimeLifecycle.superviseRestart(kind);
};

const planUiProbe = createPlanUiProbe({
  getHost,
  getSidecar,
  logger,
});

let emitAgentEvent: (envelope: AgentEventEnvelope) => void = () => undefined;

const sessionCollaboration = createSessionCollaborationService({
  getHost,
  getSidecar,
  getBridge: () => mainState.agentHostBridge,
  getActiveTurn: (sessionId) => activeTurns.get(sessionId),
  flushTranscript: async () => {
    await persistenceOutbox.flush(getHost);
    return persistenceOutbox.size() === 0;
  },
  isPluginLoaded: (pluginId) => plugins.listLoaded().some((plugin) => plugin.manifest.id === pluginId),
  isQuitting: () => mainState.quitting,
  onChanged: () => sendToRenderer(IPC.event.sessionsChanged, { reason: "session.collaboration" }),
  log: (message, data) => logger.app("runtime", "warn", message, { data }),
});

const onBackgroundWorkDrained = (sessionId: string) => {
  void mainState.agentHostBridge?.requests.reconcile(sessionId);
  void planRuntime.reconcileScheduledRun(sessionId);
  void modeServices.runs.resumeIfDeferred(sessionId);
};
const continuationServices = createAsyncContinuationServices({
  getHost, getSidecar, acquireSessionOperation,
  onRecoveredTask: (sessionId, message) => sendToRenderer(IPC.event.agentMessage, { sessionId, turnId: message.turnId, ts: Date.now(), event: { type: "message_end", message } }),
  onChanged: (sessionId, subagents) => sendToRenderer(IPC.event.subagentsChanged, { sessionId, subagents }),
  start: async (sessionId, origin) => mainState.agentHostBridge
    ? mainState.agentHostBridge.startBackgroundContinuation(sessionId, origin)
    : Promise.reject(new Error("Agent Host unavailable")),
  isQuitting: () => mainState.quitting,
  log: (message, error) => logger.app("session", "warn", message, { data: String(error) }),
  sendToast: (message) => sendToRenderer(IPC.event.toast, { message }),
  getLocale: () => mainState.updaterLocale,
  onSessionDrained: onBackgroundWorkDrained,
});
const { circuitBreaker: continuationCircuitBreaker, hasPendingBackgroundWork, backgroundContinuations, subagentContinuations } = continuationServices;

const modeServices = createModeServices({
  getHost,
  getAgentHostBridge: () => mainState.agentHostBridge,
  getSidecar,
  sendToRenderer,
  logger,
  isQuitting: () => mainState.quitting,
  hasPendingBackgroundWork,
});

/**
 * Mode-private skill access (issue #2544 §3). Built on the mode catalog so a
 * mode's `skills/` folder and its `disabledSkills` switches are the only
 * source; the session's current mode is read from the host on every load, so a
 * mode switch invalidates the previous menu selection instead of loading it.
 */
const modeSkills = createModeSkillRuntime({
  catalog: modeServices.catalog,
  getHost,
});

const planRuntime = createPlanRuntime({
  runtimeState,
  planState: planRuntimeState,
  logger,
  sendToRenderer,
  coordination: sessionCoordination,
  scheduledRunsBySession,
  activeToolCalls,
  planSubmissionTurnIds,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  approvedExecutionTurns,
  startedApprovedExecutions,
  finishedApprovedExecutions,
  dispatchingApprovedExecutions,
  inFlightExecutionFinishes,
  pendingExecutionFinishes,
  announceTurnEnded,
  emitAgentEvent: (envelope) => emitAgentEvent(envelope),
  persistInterruptionMessage: (sessionId, turnId, message) =>
    eventPersistence.persistInterruptionMessage(sessionId, turnId, message),
  acquireSessionOperation,
  resolveAgentRuntimeLaunch,
  isQuitting: () => mainState.quitting,
  onTurnSettled: async (sessionId, turnId) => {
    try {
      await sessionCollaboration.settle(sessionId, turnId);
    } finally {
      backgroundContinuations.wake();
      subagentContinuations.wake();
    }
  },
  onTurnEnded: (sessionId, turnId, end) => modeServices.runs.settleTurn(sessionId, turnId, end),
  onTurnStarted: (sessionId, turnId) => expertServices?.instances.markTurnStarted(sessionId, turnId),
  onTurnFinalized: (sessionId, turnId) => expertServices?.instances.markTurnEnded(sessionId, turnId),
  hasPendingBackgroundWork,
  settleTranscript: (sessionId) => persistenceOutbox.settleSession(sessionId, getHost),
});
const {
  finishTurn,
  finishApprovedExecution,
  dispatchApprovedPlan,
  drainApprovedPlanExecutions,
  dispatchExecutionForProposal,
} = planRuntime;

const eventPersistence = createEventPersistence({
  runtimeState,
  steeringReplies,
  completionNoticeTurns,
  activeTurns,
  activeToolCalls,
  activeToolCallKey,
  approvedExecutionIdsBySession,
  approvedExecutionTurns,
  pendingExecutionFinishes,
  planSubmissionTurnIds,
  planSubmissionTurnKey,
  inflightCheckpointer,
  persistenceOutbox,
  addActiveTurnUsage,
  logger,
  finishTurn,
  isStaleTerminalEvent,
  transcriptRewrite: sessionCoordination,
  finishApprovedExecution,
  emitAgentEvent: (envelope) => emitAgentEvent(envelope),
});
const { persistAgentEvent } = eventPersistence;

/**
 * The agent's drawn cursor and the indicator feed (ADR 0342 §10).
 *
 * The overlay is created lazily by its own module on the first draw command,
 * and it closes with the grant: a window that outlived the authority it was
 * drawn for would tell the user an action is still possible when it is not.
 */
const computerCursorOverlay = createComputerCursorOverlay({
  log: (message, data) => logger.app("runtime", "warn", message, data),
});
function publishComputerGrant(grant: ComputerGrantView | null): void {
  sendToRenderer(IPC.event.computerGrantChanged, { grant });
  if (!grant || grant.state !== "active") computerCursorOverlay.close();
}

let expertServices: ExpertServices | undefined;
const sidecarRuntime = createSidecarRuntime({
  observeBackgroundResult: backgroundContinuations.observe,
  subagentContinuations,
  runtimeState,
  steeringReplies,
  logger,
  sendToRenderer,
  persistAgentEvent,
  readPluginModelContext: pluginServices.readPluginModelContext,
  activeTurns,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  inflightCheckpointer,
  finishTurn,
  isStaleTerminalEvent,
  finishApprovedExecution,
  superviseRestart,
  isQuitting: () => mainState.quitting,
  dataDir,
  agentExtensions,
  vendorOAuth,
  listRuntimeProviders,
  modelsDevCatalog,
  effectiveSubagentModelConfig,
  browserHost,
  plugins,
  sessionProjects,
  skillScopes: createdSessionLaunchRuntime.skillScopes,
  loadUserSkillBody,
  activeUserSkills,
  loadModeSkillBody: modeSkills.loadForSession,
  disabledBuiltinSkills: runtimeDisabledBuiltinSkills,
  pluginActiveInProject,
  currentNetworkProxy,
  computerCursorOverlay,
  publishComputerGrant,
  getExpertServices: () => expertServices,
});
emitAgentEvent = sidecarRuntime.emitAgentEvent;
expertServices = createExpertServices({
  plugins, getHost, pluginActiveInProject, emitAgentEvent, logger, dataDir,
  onExpertsChanged: (payload) => sendToRenderer(IPC.event.expertsChanged, payload),
});
pluginServices.setExpertHooks({ handleStateCall: expertServices.handleStateBrokerCall, onPluginUnload: (pluginId) => { void expertServices?.instances.evictPlugin(pluginId); } });
const { startSidecar } = sidecarRuntime;
const { startHost } = createHostRuntime({
  onArtifactsChanged: pluginServices.announceArtifactsChanged,
  onBackgroundTasksChanged: backgroundContinuations.wake,
  runtimeState,
  dataDir,
  logger,
  persistenceOutbox,
  activeToolCalls,
  activeToolCallKey,
  sessionProjects,
  plugins,
  userMcp,
  expertServices,
  pluginActiveInProject,
  sendToRenderer,
  settleModeReturn: (sessionId, run) => modeServices.runs.settleReturn(sessionId, run),
  emitAgentEvent,
  togglePluginLauncher,
  finishTurn,
  isTurnDispatchable,
  finishApprovedExecution,
  activeTurns,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  importLegacyScheduled,
  superviseRestart,
  isQuitting: () => mainState.quitting,
  ensureSystemProxyRelay,
});

runtimeLifecycle = createRuntimeLifecycle({
  runtimeState,
  dataDir,
  logger,
  sendToRenderer,
  startHost,
  startSidecar: async () => {
    await startSidecar();
    foregroundCacheWarming.sync();
  },
  drainApprovedPlanExecutions,
  applyNetworkProxyFromAppSettings,
  plugins,
  setCurrentWorkspacePath,
  rememberPluginScopes,
  refreshUserMcp,
  isQuitting: () => mainState.quitting,
  getDisplayLocale: () => applicationAppearanceState.updaterLocale,
});
const { bootHostStatus, bootBackends } = runtimeLifecycle;

let voiceServiceReference: ReturnType<typeof createVoiceService> | null = null;
function isDictating(): boolean {
  const phase = voiceServiceReference?.getState().phase;
  return phase === "preparing" || phase === "starting" || phase === "listening" || phase === "transcribing" || phase === "cancelling";
}
const microphoneLeases = new MicrophoneLeaseRegistry(isDictating);
const voiceService = createVoiceService(
  dataDir + "/voice-models",
  getMainWindow,
  (token) => microphoneLeases.acquire("dictation", token),
);
voiceServiceReference = voiceService;
// The docked call widget: a desktop-level window that shows the call chrome
// wherever the user put it and sends every action back to this window, which
// stays the Live Voice owner (media, microphone lease, work scope).
const liveVoiceWidget = createLiveVoiceWidget({
  getMainWindow,
  dataDir,
  safeOpenExternal,
  log: (message, data) => logger.app("diagnostics", "warn", message, data ? { data } : undefined),
});

const liveRemoteCallers = new LiveRemoteCallers();
const liveCallService = createLiveCallService({
  remoteCallers: liveRemoteCallers,
  getHost,
  getMainWindow,
  getAgentHostBridge: () => mainState.agentHostBridge,
  getSidecar,
  getBackendRouter: () => startupState.backendRouter,
  getRemoteHosts: () => getActiveRemoteHostsBoot(),
  vendorOAuth,
  microphoneLeases,
  resolveAgentRuntimeLaunch: (sessionId, session, settings, overrides) => {
    if (!sessionLaunchRuntime) return Promise.reject(new Error("session launch runtime is not initialized"));
    return sessionLaunchRuntime.resolveAgentRuntimeLaunch(sessionId, session, settings, {
      ...overrides,
      mode: "agent",
    });
  },
  log: (level, message, data) => logger.app("provider", level, message, { data }),
  onCallView: (view) => liveVoiceWidget.publish(view),
});

/**
 * Installed applications for the plugin launcher.
 *
 * The scanning adapter needs real filesystem and Electron access, whose wiring
 * is asynchronous, while IPC registration is synchronous. This handle awaits
 * that wiring on first use, warms the first scan in the background so the first
 * `Alt+Space` already has application tiles, and reports "still scanning" until
 * it exists (docs/spec/07-plugins/18-plugin-launcher.md §4).
 */
let localAppsCatalog: LocalAppCatalog | null = null;
const localAppsReady = createDefaultLocalAppDeps().then((deps) => {
  const catalog = createLocalAppCatalog(deps);
  localAppsCatalog = catalog;
  void catalog.refresh().catch(() => undefined);
  return catalog;
});
const localApps: LocalAppCatalog = {
  list: async () => (await localAppsReady).list(),
  refresh: async () => (await localAppsReady).refresh(),
  launch: async (appId) => (await localAppsReady).launch(appId),
  isScanning: () => localAppsCatalog?.isScanning() ?? true,
  diagnostics: () => localAppsCatalog?.diagnostics() ?? [],
};

function registerIpc() {
  return registerIpcHandlers({
    modeServices,
    restartForStorage: () => {
      // The job is saved; let the caller, which may be another device, hear so first.
      setTimeout(() => {
        shutdownState.quitConfirmed = true;
        app.relaunch({ args: [...process.argv.slice(1).filter((arg) => arg !== "--pi-managed-storage"), "--pi-managed-storage"] });
        app.quit();
      }, 300);
    },
    traySessions: applicationLifecycle!.traySessions,
    ipcMain,
    getMainWindow,
    getHost,
    publishComputerGrant,
    getSidecar,
    getAgentHostBridge: () => mainState.agentHostBridge,
    getBackendRouter: () => startupState.backendRouter,
    getNotificationViewingSessionId: () => mainState.notificationViewingSessionId,
    setNotificationViewingSessionId: (sessionId: string | null) => {
      mainState.notificationViewingSessionId = sessionId;
    },
    setCacheWarmingViewingSession: foregroundCacheWarming.setViewingSession,
    /** The shell reports the session on screen; plugin surfaces read it. */
    setActivePluginSession: (next) => pluginServices.pluginSession.setActiveSession(next),
    /** The shell answers a composer suggestion through the same invoke list. */
    settleComposerSuggestion: (answer: ComposerSuggestionAnswer) =>
      pluginServices.composerSuggestion.settle(answer),
    dropPluginFile: pluginServices.dropPluginFile,
    getPluginLauncherWindow: () => mainState.pluginLauncherWindow,
    togglePluginLauncher,
    /** Same delivery path as the application menu, so readiness and focus are
     * handled once instead of by the launcher IPC. */
    openPluginMarket: () => dispatchApplicationMenuCommand("openPluginMarket"),
    safeOpenExternal,
    updater,
    dataDir,
    activeTurns,
    completionNoticeTurns,
    getTurnFinalization: (id: string, turn: string) => sessionCoordination.turnFinalizations.get(sessionCoordination.planSubmissionTurnKey(id, turn)),
    isTurnDispatchable,
    sessionProjects,
    skillScopes: createdSessionLaunchRuntime.skillScopes,
    persistenceOutbox,
    logger,
    plugins,
    localApps,
    speech,
    sessionCapabilityContext,
    enrichSession,
    acquireSessionOperation,
    beginTranscriptRewrite: eventPersistence.beginTranscriptRewrite,
    forgetTranscriptRewriteHistory: sessionCoordination.forgetTranscriptRewriteHistory,
    recordTurnStart,
    observePersistedUserMessage,
    stripWinLongPrefix,
    normalizeSettings,
    validateSettingsWrite,
    testNetworkProxy,
    applyNetworkProxyFromAppSettings,
    currentNetworkProxy,
    applyApplicationMenuSettings,
    applyDeveloperMode,
    applyPreventScreenSleep,
    applyKeepAwakeWhileRunning,
    applyForegroundCacheWarming: foregroundCacheWarming.applySettings,
    resolveEffectiveCommandShell,
    modelsDevCatalog,
    vendorOAuth,
    enrichProvider,
    listRuntimeProviders,
    enrichProviderList,
    bindingForModel,
    agentExtensions,
    activeUserSkills,
    pluginActiveInProject,
    getWorkPanelReservationWidth: () => mainState.requestedWorkPanelReservation,
    setWorkPanelReservationWidth: (width: number) => {
      mainState.requestedWorkPanelReservation = width;
    },
    setWorkPanelReservation: (state: WorkPanelReservationState) => {
      mainState.workPanelReservation = state;
    },
    getWorkPanelChatWidthSetter: () => mainState.setWorkPanelChatWidthForWindow,
    applyCloseBehavior,
    getCloseBehavior: () => mainState.closeBehavior,
    isMacosWindowTranslucent: () => mainState.macosWindowTranslucency,
    markMenuRendererReady,
    markLifecycleDialogRendererReady,
    respondLifecycleDialog,
    executeNativeMenuAction,
    scheduledRunsBySession,
    continuationCircuitBreaker, subagentContinuations,
    onBackgroundWorkDrained,
    isQuitting: () => mainState.quitting,
    isDevelopmentBuild,
    browserHost,
    clipboardHistory,
    recordPastedClipboardFiles,
    currentWorkspacePath,
    setCurrentWorkspacePath,
    withGitBranch,
    activeTurnUsages,
    approvedExecutionIdsBySession,
    claimedExecutionSessions,
    resolveAgentRuntimeLaunch,
    resolveSessionModel: createdSessionLaunchRuntime.resolveSessionModel,
    finishTurn,
    lockAbortReason,
    finishApprovedExecution,
    dispatchApprovedPlan,
    dispatchExecutionForProposal,
    emitAgentEvent,
    userMcp,
    mcpOAuth,
    refreshUserMcp,
    describeError,
    activeUserSubagentDocuments,
    runtimeDisabledBuiltinSkills,
    disabledBuiltinSubagents,
    disabledBuiltinSkills,
    pluginViews,
    pluginScopes,
    rememberPluginScopes,
    pluginPanels,
    getUpdaterLocale: () => mainState.updaterLocale,
    getPluginPanelTheme: () => mainState.pluginPanelTheme,
    isDeveloperMode: () => mainState.developerMode,
    sendToRenderer,
    voiceService,
    liveCallService,
    liveRemoteCallers,
    liveVoiceWidget,
    expertServices,
  });
}

// Default hardening for every web contents Electron creates.
app.on("web-contents-created", (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => { event.preventDefault(); });
});

const liveLifecycleWindows = new WeakSet<BrowserWindow>();
app.on("browser-window-created", (_event, window) => {
  queueMicrotask(() => {
    if (getMainWindow() !== window || liveLifecycleWindows.has(window)) return;
    liveLifecycleWindows.add(window);
    const contentsId = window.webContents.id;
    foregroundCacheWarming.observeWindow(window);
    window.on("hide", () => {
      void liveCallService.endForWebContents(contentsId, "window-hidden");
    });
    window.webContents.on("did-start-navigation", (_event, _url, _inPlace, isMainFrame) => {
      if (isMainFrame) void liveCallService.endForWebContents(contentsId, "window-navigated", true);
    });
    window.webContents.once("render-process-gone", () => {
      void liveCallService.endForWebContents(contentsId, "renderer-gone", true);
    });
    window.webContents.once("destroyed", () => {
      void liveCallService.endForWebContents(contentsId, "renderer-gone", true);
    });
  });
});
void app.whenReady().then(() => {
  foregroundCacheWarming.observePowerMonitor(powerMonitor);
  installLiveMicrophonePermissionHandlers({
    targetSession: session.defaultSession,
    getMainWindow,
    hasReservation: (owner) => liveCallService.hasMicrophoneReservation(owner),
  });
  powerMonitor.on("suspend", () => void liveCallService.endForLifecycle("app-suspended"));
  // A phone calls precisely while nobody sits at this computer.
  powerMonitor.on("lock-screen", () => { if (!liveCallService.isRemoteCall()) void liveCallService.endForLifecycle("app-suspended"); });
});

// The widget is chrome for a call this window owns; it must never outlive the app.
app.once("will-quit", () => {
  liveVoiceWidget.close();
  void expertServices?.dispose();
});

/** Due autonomous goals (issue #1995), resumed through host-core admission. */
const goalResumptions = createGoalResumptions({
  getHost,
  startContinuation: async (sessionId) => {
    const bridge = mainState.agentHostBridge;
    if (!bridge) throw Object.assign(new Error("Agent Host unavailable"), { errorCode: "AGENT_UNAVAILABLE" });
    return bridge.startModeContinuation(sessionId, "host", GOAL_RESUME_CONTENT);
  },
  report: (error) => logger.app("runtime", "warn", "goal resumption failed", { data: String(error) }),
  isQuitting: () => mainState.quitting,
});

registerApplicationStartup({
  hasSingleInstanceLock,
  state: startupState,
  dataDir,
  logger,
  updater,
  modelsDevCatalog,
  plugins,
  isSessionBusy,
  isQuitting: () => mainState.quitting,
  hasPendingTranscriptMessage: (sessionId, messageId) => persistenceOutbox.hasPendingAppend(sessionId, messageId),
  getHost,
  getMainWindow,
  sendToRenderer,
  applyDevelopmentBranding,
  createTray,
  dispatchApplicationMenuCommand,
  dispatchNativeMenuAction,
  prewarmPluginLauncher,
  prewarmBuiltinViews: () => prewarmBuiltinViews(plugins, pluginViews, id => pluginActiveInProject(id, currentWorkspacePath()), mainState),
  registerIpc,
  bootBackends,
  planUiProbe,
  resumeDueGoals: goalResumptions.tick,
  applyApplicationMenuSettings,
  applyDeveloperMode,
  applyMacosWindowTranslucency,
  applyPreventScreenSleep,
  applyKeepAwakeWhileRunning,
  applyForegroundCacheWarming: foregroundCacheWarming.applySettings,
  applyPluginLauncherShortcut,
  applyToggleWindowShortcut,
  ensureWindow,
  revealMainWindow: revealMainWindowForUserAction,
  bootHostStatus,
  flushPendingApplicationMenuCommands,
  invokeSessionCollaboration: sessionCollaboration.invoke,
  onSessionQueueChange: () => {
    void sessionCollaboration.drain().catch((error: unknown) => {
      logger.app("runtime", "warn", "session callback drain failed", { data: String(error) });
    });
  },
});

registerShutdownHandlers({
  hasSingleInstanceLock,
  state: shutdownState,
  requiresQuitConfirmationForFocus: () => {
    if (process.platform !== "win32") return false;
    const focused = BrowserWindow.getFocusedWindow();
    return focused !== null && focused !== getMainWindow();
  },
  hasActiveSessionWork: () =>
    activeTurns.size > 0 ||
    sessionCoordination.turnFinalizations.size > 0 ||
    sessionCoordination.sessionOperationTails.size > 0 ||
    isDictating() ||
    liveCallService.hasActiveCall() ||
    scheduledRunsBySession.size > 0 ||
    claimedExecutionSessions.size > 0 ||
    subagentContinuations.hasOutstandingWork(),
  getHost,
  getSidecar,
  getMcpControl: () => mainState.mcpControl,
  activeTurns,
  persistenceOutbox,
  inflightCheckpointer,
  flushEventPersistence: eventPersistence.flush,
  pluginPanels,
  plugins, userMcp,
  mcpOAuth,
  browserHost,
  pluginViews,
  composerSuggestion: pluginServices.composerSuggestion,
  updater,
  logger,
  confirmQuitDialog,
  disposePowerSaveBlockers,
  liveCallService,
  disposeSystemProxyRelay,
  disposeContinuations: () => { mainState.agentHostBridge?.requests.dispose(); continuationServices.dispose(); },
});

registerApplicationActivation({
  restoreMainWindow,
  isQuitting: () => mainState.quitting,
  isApplicationBooted: () => applicationLifecycleState.applicationBooted,
  hasVisibleWindow,
});
