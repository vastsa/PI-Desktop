import { join } from "node:path";
import { dialog, shell, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from "electron";
import { err, ErrorCodes, IPC, ok, type LifecycleDialogChoice, type ModelInfo, type Result } from "@pi-desktop/shared";
import type { AgentHostBridge } from "../agent-host-bridge";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import { ROUTE_LOCAL, type BackendRouter } from "../remote/backend-router";
import { registerAgentExtensionIpc } from "../agent-extensions-ipc";
import { readNpmPath, writeNpmPath } from "../npm-preferences";
import { registerAgentIpc } from "./agent-ipc";
import { registerAppIpc } from "./app-ipc";
import { registerDiagnosticsIpc } from "./diagnostics-ipc";
import { registerStartupAnimationIpc } from "./startup-animation-ipc";
import { registerMarketIpc } from "./market-ipc";
import { registerMcpIpc } from "./mcp-ipc";
import type { McpOAuthManager } from "../mcp-oauth";
import { searchMcpMarket } from "../mcp-registry-catalog";
import { registerNotificationIpc } from "./notification-ipc";
import { registerPluginIpc } from "./plugin-ipc";
import { registerPluginUiIpc } from "./plugin-ui-ipc";
import { registerPluginLauncherIpc } from "./plugin-launcher-ipc";
import { registerComputerIpc } from "./computer-ipc";
import { registerJevIpc } from "./jev-ipc";
import { registerModesIpc } from "./modes-ipc";
import type { ModeServices } from "../runtime/mode-services";
import { enabledModeSkills } from "../runtime/mode-skills";
import { GOAL_RESTORE_CONTENT, restoreGoalRun } from "../runtime/goal-restore";
import type { GoalRestoreHook } from "../runtime/goal-recovery";
import { registerProviderIpc } from "./provider-ipc";
import { registerScheduledIpc } from "./scheduled-ipc";
import { registerSessionIpc } from "./session-ipc";
import { getCodexChatBridge } from "../codex/codex-chat-bridge";
import { registerSettingsIpc } from "./settings-ipc";
import { registerSidebarCollaborationIpc } from "./sidebar-collaboration-ipc";
import { registerStorageIpc } from "../storage/ipc";
import { registerConfigSyncIpc } from "./config-sync-ipc";
import { registerBackgroundTasksIpc } from "./background-tasks-ipc";
import { registerGoalsIpc } from "./goals-ipc";
import { registerSkillsIpc } from "./skills-ipc";
import { registerAgentImportIpc } from "./agent-import-ipc";
import { registerRemoteHostIpc } from "./remote-host-ipc";
import { fetchSkillMarketDocument, searchSkillMarket } from "../skill-market-catalog";
import { registerWindowIpc } from "./window-ipc";
import { registerWorktreeIpc } from "./worktree-ipc";
import { createComposerTemplateLoader, registerWorkspaceIpc } from "./workspace-ipc";
import { registerComposerIpc } from "./composer-ipc";
import { registerSpeechIpc } from "./speech-ipc";
import { registerVoiceIpc } from "./voice-ipc";
import { registerLiveVoiceIpc } from "./live-voice-ipc";
import { readCompletedResult } from "../live-voice/completed-result";
import type { LiveCallService } from "../live-voice/call-service";
import { createJarvisCoordinator } from "../jarvis/coordinator";
import { JarvisCoordinatorCleanup, RendererCleanupProbe, createCleanupDocumentWatcher } from "../jarvis/coordinator-cleanup";
import { ComposerDraftStatusProbe } from "../jarvis/composer-draft-status";
import { liveOwnerFrame, liveOwnerFromWebContents } from "../live-voice/owner";
import type { ComposerSuggestionAnswer } from "../services/composer-suggestion";
import type { LiveVoiceWidget } from "../live-voice/widget-window";
import type { IpcRegistrar } from "./types";
import type { createTraySessions } from "../tray-sessions";

import { registerLanWebUiIpc } from "../lan-webui/ipc";

export type RegisterIpcDependencies = {
  isQuitting: () => boolean;
  ipcMain: IpcMain;
  getMainWindow: () => BrowserWindow | null;
  getHost: () => HostProcess | null;
  /** Push the live computer-use grant to the renderer's indicator. */
  publishComputerGrant: (grant: import("@pi-desktop/shared").ComputerGrantView | null) => void;
  traySessions: ReturnType<typeof createTraySessions>;
  getSidecar: () => AgentSidecar | null;
  getAgentHostBridge: () => AgentHostBridge | null;
  /**
   * Resolves the remote backend router once it exists. Renderer IPC calls whose
   * session is owned by a paired remote host are forwarded through it; every
   * other call — including all internal invokes — runs the local handler
   * unchanged. Null until the router is wired (and in tests).
   */
  getBackendRouter?: () => BackendRouter | null;
  getNotificationViewingSessionId: () => string | null;
  setNotificationViewingSessionId: (sessionId: string | null) => void;
  setCacheWarmingViewingSession: (sessionId: string | null) => void;
  applyForegroundCacheWarming: (settings?: { foregroundCacheWarmingEnabled?: unknown } | null) => void;
  /** The session on screen, as the shell reported it (plugin `session:activated`). */
  setActivePluginSession: (
    next: { sessionId: string; projectPath: string | null } | null,
  ) => void;
  /** The shell's answer to a composer suggestion it was offered (ADR 0333). */
  settleComposerSuggestion: (answer: ComposerSuggestionAnswer) => boolean;
  dropPluginFile: (payload: unknown) => Promise<import("@pi-desktop/shared").ComposerPastedFile | null>;
  activeUserSubagentDocuments: (...args: any[]) => Promise<any>;
  disabledBuiltinSubagents: () => Promise<string[]>;
  disabledBuiltinSkills: () => Promise<string[]>;
  /** Host activation plus the inline-visualization switch, for runtime consumers. */
  runtimeDisabledBuiltinSkills: () => Promise<string[]>;
  completionNoticeTurns: Set<string>;
  /** Mode definition catalog and staged run coordination (ADR mode-definitions). */
  modeServices: ModeServices;
  liveCallService?: LiveCallService;
  liveVoiceWidget?: LiveVoiceWidget;
  jarvisCaptureStatus?: () => unknown;
  isSessionBusy: (sessionId: string) => boolean;
  restartForStorage: () => void;
  mcpOAuth?: McpOAuthManager;
  markLifecycleDialogRendererReady: (window: BrowserWindow) => boolean;
  respondLifecycleDialog: (senderWindowId: number, requestId: unknown, choice: LifecycleDialogChoice) => boolean;
  [name: string]: any;
};

function wrap<T>(fn: () => Promise<T>): Promise<Result<T>> {
  return fn()
    .then((data) => ok(data))
    .catch((e: any) =>
      err(
        e?.data?.errorCode || e?.errorCode || ErrorCodes.INTERNAL,
        e instanceof Error ? e.message : String(e),
        { retriable: e?.data?.retriable === true, details: e?.data },
      ),
    );
}

export function registerIpcHandlers(dependencies: RegisterIpcDependencies) {
  const {
    ipcMain,
    getMainWindow,
    getHost,
    publishComputerGrant,
    getSidecar,
    getAgentHostBridge,
    getBackendRouter,
    getNotificationViewingSessionId,
    setNotificationViewingSessionId,
    setCacheWarmingViewingSession,
    setActivePluginSession,
    settleComposerSuggestion,
    dropPluginFile,
    getPluginLauncherWindow,
    togglePluginLauncher,
    openPluginMarket,
    safeOpenExternal,
    updater,
    dataDir,
    activeTurns,
    completionNoticeTurns,
    isTurnDispatchable,
    sessionProjects,
    persistenceOutbox,
    logger,
    plugins,
    localApps,
    speech,
    sessionCapabilityContext,
    enrichSession,
    acquireSessionOperation,
    beginTranscriptRewrite,
    forgetTranscriptRewriteHistory,
    recordTurnStart,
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
    applyForegroundCacheWarming,
    resolveEffectiveCommandShell,
    modelsDevCatalog,
    vendorOAuth,
    enrichProvider,
    listRuntimeProviders,
    enrichProviderList,
    bindingForModel,
    agentExtensions,
    activeUserSkills,
    activeUserSubagentDocuments,
    disabledBuiltinSubagents,
    disabledBuiltinSkills,
    runtimeDisabledBuiltinSkills,
    pluginActiveInProject,
    getWorkPanelReservationWidth,
    setWorkPanelReservationWidth,
    setWorkPanelReservation,
    getWorkPanelChatWidthSetter,
    applyCloseBehavior,
    getCloseBehavior,
    isMacosWindowTranslucent,
    markMenuRendererReady,
    markLifecycleDialogRendererReady,
    respondLifecycleDialog,
    traySessions,
    executeNativeMenuAction,
    scheduledRunsBySession,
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
    pluginViews,
    pluginScopes,
    rememberPluginScopes,
    pluginPanels,
    getUpdaterLocale,
    getPluginPanelTheme,
    isDeveloperMode,
    sendToRenderer,
    voiceService,
    liveCallService,
    liveVoiceWidget,
  } = dependencies;


  const ipcHandlers = new Map<string, (...args: any[]) => Promise<any>>();
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    const handler = async (...args: any[]) => {
      await getCodexChatBridge()?.prepareCall(channel, args);
      const router = getBackendRouter?.();
      if (router) {
        const outcome = await router.route(channel, args);
        if (outcome !== ROUTE_LOCAL) return outcome.value;
      }
      const result = await fn(...args);
      traySessions.observeInvoke(channel);
      return result;
    };
    ipcHandlers.set(channel, handler);
    // Renderer and native-control callers use the same ownership routing.
    // Unbound local sessions retain their existing domain handlers.
    ipcMain.handle(channel, async (_event, ...args) =>
      wrap(async () => {
        return handler(...args);
      }),
    );
  };
  const handleWithEvent = (
    channel: string,
    fn: (event: IpcMainInvokeEvent, ...args: any[]) => Promise<any>,
  ) => {
    ipcMain.handle(channel, async (event, ...args) =>
      wrap(() => fn(event, ...args)),
    );
  };
  const assertMainWindowSender = (event: IpcMainInvokeEvent): void => {
    if (event.sender.id !== getMainWindow()?.webContents.id) {
      throw Object.assign(new Error("renderer is not the main window"), {
        errorCode: "PERMISSION_DENIED",
      });
    }
  };

  const optionalWorkspaceRoot = async (): Promise<string | null> => {
    const currentHost = getHost();
    if (!currentHost) return null;
    try {
      const result = (await currentHost.call("workspace.get")) as {
        workspace: { path?: string } | null;
      };
      return result.workspace?.path ?? null;
    } catch {
      return null;
    }
  };

  const registrar: IpcRegistrar = {
    ipcMain,
    handle,
    handleWithEvent,
    assertMainWindowSender,
  };

  registerAppIpc({
    registrar,
    getHost,
    getPluginLauncherWindow,
    togglePluginLauncher,
    safeOpenExternal,
    updater,
  });
  registerStorageIpc({ registrar, getMainWindow, restart: dependencies.restartForStorage });
  registerNotificationIpc({
    registrar,
    getHost,
    getMainWindow,
    getViewingSessionId: getNotificationViewingSessionId,
    setViewingSessionId: (id, cacheWarming) => {
      setNotificationViewingSessionId(id);
      setCacheWarmingViewingSession(cacheWarming ? id : null);
    },
    sendToRenderer,
  });
  registerSidebarCollaborationIpc(registrar, getHost);
  registerSessionIpc({
    registrar,
    getHost,
    getSidecar,
    dataDir,
    activeTurns,
    sessionProjects,
    persistenceOutbox,
    logger,
    plugins,
    sessionCapabilityContext,
    enrichSession,
    acquireSessionOperation,
    beginTranscriptRewrite,
    forgetTranscriptRewriteHistory,
    stripWinLongPrefix,
    modeCatalog: dependencies.modeServices.catalog,
    onSessionDeleted: (sessionId) => {
      pluginViews.closeContext({ sessionId });
      getAgentHostBridge()?.agentHost.forgetSession(sessionId);
    },
  });
  registerSettingsIpc({
    registrar,
    sendToRenderer,
    getHost,
    getSidecar,
    dataDir,
    normalizeSettings,
    validateSettingsWrite,
    testNetworkProxy,
    applyNetworkProxyFromAppSettings,
    currentNetworkProxy,
    applyApplicationMenuSettings,
    applyDeveloperMode,
    applyPreventScreenSleep,
    applyKeepAwakeWhileRunning,
    applyMaxQueuedTurnsPerSession: (settings) => {
      getAgentHostBridge()?.setMaxQueuedTurnsPerSession(settings?.maxQueuedTurnsPerSession);
    },
    applyForegroundCacheWarming,
    applyUpdatePreference: (preference) => updater.setPreference(preference),
    resolveEffectiveCommandShell,
    liveCallService,
  });
  registerConfigSyncIpc({
    registrar,
    getHost,
    sendToRenderer,
  });
  registerBackgroundTasksIpc({
    registrar,
    getHost,
  });
  // The run a resumed goal lost when its session was stopped (#1995): the Goal
  // mode's own definition carries it again, and the Agent Host admission is
  // what continues it. A host that is not up yet is a reason to try again, not
  // a goal to give up on.
  const restoreStoppedGoalRun: GoalRestoreHook = (input) => {
    const bridge = getAgentHostBridge();
    if (!bridge) {
      return Promise.resolve({
        restored: false,
        dispatched: false,
        retriable: true,
        reason: "the Agent Host is unavailable",
      });
    }
    return restoreGoalRun(
      {
        getHost,
        goalDefinition: () => dependencies.modeServices.catalog.definition("goal"),
        startContinuation: (sessionId) => bridge.startModeContinuation(sessionId, "host", GOAL_RESTORE_CONTENT),
        report: (message, data) =>
          logger.app("runtime", "warn", message, data === undefined ? undefined : { data }),
      },
      input,
    );
  };
  // The session's durable goal (issue #1995): five pass-through channels; the
  // Host owns every rule and its `goals.changed` push keeps the bar current.
  registerGoalsIpc({
    registrar,
    getHost,
    // Lifting a goal out of `paused` after a Stop gives it the run that Stop
    // closed back, through the admission a user turn uses.
    restore: restoreStoppedGoalRun,
    report: (message, data) =>
      logger.app("runtime", "warn", message, data === undefined ? undefined : { data }),
  });
  const invalidateCacheWarming = async () => {
    await getSidecar()?.call("agent.invalidateCacheWarming", { all: true }).catch(() => undefined);
  };
  registerProviderIpc({
    registrar,
    invalidateCacheWarming,
    getHost,
    modelsDevCatalog,
    vendorOAuth,
    logger,
    enrichProvider,
    listRuntimeProviders,
    enrichProviderList,
    bindingForModel,
    onProviderInvalidated: async (providerId) => {
      await getSidecar()?.call("agent.invalidateCacheWarming", { providerId }).catch(() => undefined);
      await liveCallService?.invalidateProvider(providerId);
    },
  });
  registerJevIpc({ registrar, logger });
  registerModesIpc({
    registrar,
    invalidateCacheWarming,
    catalog: dependencies.modeServices.catalog,
    runs: dependencies.modeServices.runs,
    // Opening a mode's `skills/` folder is the only path this feature hands to
    // the OS, and the path is the one the catalog derived for that mode id.
    openPath: (path) => shell.openPath(stripWinLongPrefix(path)),
  });
  registerComputerIpc({ registrar, getHost, publishGrant: publishComputerGrant });
  registerWorktreeIpc({
    registrar,
    getHost,
    logger,
    openPath: (path) => shell.openPath(path),
    stripWinLongPrefix,
  });
  const loadComposerTemplatesCached = createComposerTemplateLoader(logger);
  const composerCommandService = registerComposerIpc({
    registrar,
    userMcp,
    refreshUserMcp,
    plugins,
    agentExtensions,
    optionalWorkspaceRoot,
    activeUserSkills,
    disabledBuiltinSkills: runtimeDisabledBuiltinSkills,
    modeSkills: (mode) => enabledModeSkills(dependencies.modeServices.catalog, mode).catch(() => []),
    pluginActiveInProject,
    loadComposerTemplatesCached,
  });
  registerWindowIpc({
    setTraySessionPreferences: traySessions.setPreferences,
    registrar,
    getMainWindow,
    getWorkPanelReservationWidth,
    setWorkPanelReservationWidth,
    setWorkPanelReservation,
    getWorkPanelChatWidthSetter,
    applyCloseBehavior,
    getCloseBehavior,
    isMacosWindowTranslucent,
    markMenuRendererReady,
    markLifecycleDialogRendererReady,
    respondLifecycleDialog,
    executeNativeMenuAction,
  });
  registerScheduledIpc({
    registrar,
    getHost,
    scheduledRunsBySession,
    isQuitting: dependencies.isQuitting,
    invoke: async (channel, args) => {
      const handler = ipcHandlers.get(channel);
      if (!handler) throw new Error("scheduled prompt handler unavailable");
      return handler(...args);
    },
  });
  registerWorkspaceIpc({
    registrar,
    getMainWindow,
    getHost,
    getSidecar,
    dataDir,
    isDevelopmentBuild,
    plugins,
    browserHost,
    clipboardHistory,
    recordPastedClipboardFiles,
    currentWorkspacePath,
    setCurrentWorkspacePath,
    withGitBranch,
    stripWinLongPrefix,
    onProjectRemoved: (projectPath) => pluginViews.closeContext({ projectPath }),
  });

  registerAgentExtensionIpc({
    handle,
    bridge: agentExtensions,
    window: getMainWindow,
    dialogs: dialog,
    getLocale: getUpdaterLocale,
    getNpmPath: () => readNpmPath(dataDir),
    setNpmPath: (path) => writeNpmPath(dataDir, path),
    importRoot: join(dataDir, "plugins", "imported"),
    loadDevPlugin: async (path) => {
      const currentHost = getHost();
      if (!currentHost) throw new Error("host unavailable");
      const loaded = await currentHost.call<{ plugin: any }>("plugins.loadDev", { path });
      await plugins.loadFromPath(path, loaded.plugin?.permissions ?? [], { development: true });
      if (loaded.plugin?.id) plugins.watchDevPlugin(loaded.plugin.id);
      sendToRenderer(IPC.event.pluginChanged, { reason: "importExtension", pluginId: loaded.plugin?.id });
      return loaded;
    },
    runCommand: async (input) => {
      const currentSidecar = getSidecar();
      if (!currentSidecar) throw new Error("agent sidecar unavailable");
      return currentSidecar.call<{ handled: boolean }>("extensions.command.run", input);
    },
  });
  registerAgentIpc({
    registrar,
    getHost,
    getSidecar,
    getAgentHostBridge,
    cancelSessionTools: (sessionId: string, reason?: string) => {
      plugins.cancelSessionTools(sessionId, reason);
      userMcp.cancelSessionCalls(sessionId);
    },
    logger,
    agentExtensions,
    persistenceOutbox,
    dataDir,
    activeTurns,
    completionNoticeTurns,
    recordTurnStart,
    observePersistedUserMessage: dependencies.observePersistedUserMessage,
    scheduledRunsBySession,
    isTurnDispatchable,
    activeTurnUsages,
    approvedExecutionIdsBySession,
    claimedExecutionSessions,
    resolveAgentRuntimeLaunch,
    acquireSessionOperation,
    finishTurn,
    lockAbortReason,
    finishApprovedExecution,
    dispatchApprovedPlan,
    dispatchExecutionForProposal,
    emitAgentEvent,
    setNotificationViewingSessionId,
    optionalWorkspaceRoot,
    composerCommandService,
    loadComposerTemplatesCached,
    modeRuns: dependencies.modeServices.runs,
  });

  registerPluginIpc({
    registrar,
    getHost,
    plugins,
    agentExtensions,
    browserHost,
    pluginViews,
    pluginScopes,
    rememberPluginScopes,
    sendToRenderer,
    logger,
  });


  registerMcpIpc({
    registrar,
    getHost,
    invalidateCacheWarming,
    userMcp,
    oauth: mcpOAuth,
    currentWorkspacePath,
    refreshUserMcp,
    describeError,
    sendToRenderer,
    searchMcpMarket,
  });


  registerSkillsIpc({
    modeCatalog: dependencies.modeServices.catalog,
    registrar,
    getHost,
    searchSkillMarket,
    fetchSkillMarketDocument,
    optionalWorkspaceRoot,
    activeUserSubagentDocuments,
    disabledBuiltinSubagents,
    disabledBuiltinSkills,
    stripWinLongPrefix,
    sendToRenderer,
    logger,
  });


  registerAgentImportIpc({
    registrar,
    getHost,
    invalidateCacheWarming,
    sendToRenderer,
    refreshUserMcp,
    currentWorkspacePath,
  });

  registerPluginUiIpc({
    registrar,
    plugins,
    browserHost,
    pluginViews,
    pluginPanels,
    pluginActiveInProject,
    currentWorkspacePath,
    getUpdaterLocale,
    getPluginPanelTheme,
    setActivePluginSession,
    settleComposerSuggestion,
    dropPluginFile,
  });
  registerPluginLauncherIpc({
    registrar,
    getHost,
    getPluginLauncherWindow,
    plugins,
    localApps,
    getLocale: getUpdaterLocale,
    openPluginMarket,
  });
  registerSpeechIpc({ registrar, speech });

  if (voiceService) {
    registerVoiceIpc({ registrar, voiceService });
  }
  if (liveCallService && liveVoiceWidget) {
    const draftProbe = new ComposerDraftStatusProbe((owner, request) => {
      const frame = liveOwnerFrame(getMainWindow(), owner);
      if (!frame) throw new Error("composer renderer unavailable");
      frame.send(IPC.event.composerDraftStatusRequest, request);
    });
    const refreshDraftOwner = createCleanupDocumentWatcher(
      () => getMainWindow()?.webContents ?? null, () => draftProbe.invalidate(),
    );
    const cleanupProbe = new RendererCleanupProbe((owner, request) => {
      const frame = liveOwnerFrame(getMainWindow(), owner);
      if (!frame) throw new Error("cleanup renderer unavailable");
      frame.send(IPC.event.sessionCleanupRequest, request);
    });
    const refreshCleanupOwner = createCleanupDocumentWatcher(
      () => getMainWindow()?.webContents ?? null, () => cleanupProbe.invalidate(),
    );
    const coordinatorCleanup = new JarvisCoordinatorCleanup({
      probe: cleanupProbe, refreshOwner: refreshCleanupOwner, host: getHost, acquireSessionOperation,
      isBusy: id => dependencies.isSessionBusy(id),
      drain: async id => {
        const host = getHost();
        if (!host) throw new Error("host unavailable");
        await persistenceOutbox.prepareSessionMutation(id, () => host);
      },
      forget: id => { forgetTranscriptRewriteHistory(id); sessionProjects.delete(id); },
      warn: () => logger.app("jarvis", "warn", "coordinator cleanup deferred"),
    });
    registerLiveVoiceIpc({ registrar, service: liveCallService, getMainWindow, widget: liveVoiceWidget,
      automationEnabled: async () => (await getHost()?.call<{ jarvisEnabled?: boolean }>("settings.get"))?.jarvisEnabled === true,
      captureStatus: dependencies.jarvisCaptureStatus,
      readCompletedResult: source => readCompletedResult(async value => {
        const bridge = getCodexChatBridge();
        if (!bridge) throw Object.assign(new Error("Result owner unavailable"), { errorCode: "LIVE_WORK_NOT_READY" });
        return bridge.readCompletedResultSource(value.sessionId, value.turnId);
      }, source),
      cleanupProbe, coordinatorCleanup,
      composerDraftStatus: async () => {
        refreshDraftOwner();
        const window = getMainWindow();
        return draftProbe.read(window ? liveOwnerFromWebContents(window, window.webContents) : null);
      },
      completeComposerDraftStatus: (owner, raw) => draftProbe.complete(owner, raw),
      createCoordinator: () => createJarvisCoordinator({ dataDir,
        settings: async () => { const host = getHost(); if (!host) throw new Error("host unavailable"); return host.call("settings.get"); },
        invoke: invokeRegistered, createChannel: IPC.invoke.sessionCreate, configureChannel: IPC.invoke.sessionConfigure }),
    });
  }

  registerRemoteHostIpc({ registrar });

  registerMarketIpc({
    registrar,
    getHost,
    plugins,
    agentExtensions,
    optionalWorkspaceRoot,
    pluginActiveInProject,
    sendToRenderer,
  });


  registerDiagnosticsIpc({
    registrar,
    dataDir,
    stripWinLongPrefix,
    isDeveloperMode,
    getMainWindow,
  });

  registerStartupAnimationIpc({ registrar, dataDir, stripWinLongPrefix });


  async function invokeRegistered(channel: string, args: readonly unknown[] = []) {
    const handler = ipcHandlers.get(channel);
    if (!handler) {
      throw Object.assign(new Error(`IPC channel is not available to external agents: ${channel}`), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    return handler(...args);
  }

  registerLanWebUiIpc({
    registrar,
    dataDir,
    sendToRenderer,
    log: (level, message, data) => logger.app("runtime", level, message, data === undefined ? undefined : { data }),
    workspace: {
      getHost,
      getBridge: () => getAgentHostBridge(),
      invoke: (channel, args) => invokeRegistered(channel, args),
      acquireSessionOperation,
      readCachedModels: async (providerId) => {
        const result: { models: ModelInfo[] } = await invokeRegistered(IPC.invoke.providersListModels, [{ providerId, source: "cache" }]);
        return result.models;
      },
      channels: {
        sessionCreate: IPC.invoke.sessionCreate,
        sessionConfigure: IPC.invoke.sessionConfigure,
        sessionRename: IPC.invoke.sessionRename,
        projectGroupRename: IPC.invoke.projectGroupRename,
        agentAbort: IPC.invoke.agentAbort,
        toolResolvePermission: IPC.invoke.toolResolvePermission,
      },
      activeTurns,
      isTurnDispatchable,
    },
  });

  return invokeRegistered;
}
