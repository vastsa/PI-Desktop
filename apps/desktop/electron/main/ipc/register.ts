import { registerSessionConfigureIpc } from "./session-configure-ipc";
import { registerSessionModelIpc } from "./session-model-ipc";
import { join } from "node:path";
import { dialog, safeStorage, shell, type BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from "electron";
import { err, ErrorCodes, IPC, ok, type LifecycleDialogChoice, type ModelInfo, type Result } from "@pi-desktop/shared";
import type { AgentHostBridge } from "../agent-host-bridge";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import { ROUTE_LOCAL, type BackendRouter } from "../remote/backend-router";
import { registerAgentExtensionIpc } from "../agent-extensions-ipc";
import { readNpmPath, writeNpmPath } from "../npm-preferences";
import type { SessionSkillScopes } from "../runtime/session-skill-scopes";
import { markComposerReferences } from "../session-references";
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
import { createRemotePluginUi } from "../plugin-remote-ui";
import { registerPluginLauncherIpc } from "./plugin-launcher-ipc";
import { registerComputerIpc } from "./computer-ipc";
import { registerJevIpc } from "./jev-ipc";
import { registerModesIpc } from "./modes-ipc";
import { registerExpertsIpc } from "./experts-ipc";
import type { ExpertServices } from "../experts";
import type { ModeServices } from "../runtime/mode-services";
import { createModeSkillRuntime } from "../runtime/mode-skills";
import { resolveSessionCapabilityTarget } from "../runtime/provider-catalog";
import { registerProviderIpc } from "./provider-ipc";
import { registerScheduledIpc } from "./scheduled-ipc";
import { sessionForFiles } from "../remote/workspace-file-scope";
import { registerSessionIpc } from "./session-ipc";
import { registerSettingsIpc } from "./settings-ipc";
import { registerSidebarCollaborationIpc } from "./sidebar-collaboration-ipc";
import { registerStorageIpc } from "../storage/ipc";
import { registerBrowserCookiesIpc } from "../browser-cookies/ipc";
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
import type { LiveCallService } from "../live-voice/call-service";
import type { ComposerSuggestionAnswer } from "../services/composer-suggestion";
import type { LiveVoiceWidget } from "../live-voice/widget-window";
import type { IpcRegistrar } from "./types";
import type { createTraySessions } from "../tray-sessions";

import { registerLanWebUiIpc } from "../lan-webui/ipc";
import { tapInvoke } from "../racp-host/tap";

export type RegisterIpcDependencies = {
  subagentContinuations?: import("../runtime/subagent-handoff").DeliveryView;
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
  /** The Skill sources each admitted turn published (ADR remote-project-skills). */
  skillScopes: SessionSkillScopes;
  /** Mode definition catalog and staged run coordination (ADR mode-definitions). */
  modeServices: ModeServices;
  expertServices?: ExpertServices;
  liveCallService?: LiveCallService;
  liveRemoteCallers?: import("../live-voice/remote-callers").LiveRemoteCallers;
  liveVoiceWidget?: LiveVoiceWidget;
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
    skillScopes,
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
    liveRemoteCallers,
    liveVoiceWidget,
  } = dependencies;


  const ipcHandlers = new Map<string, (...args: any[]) => Promise<any>>();
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    const handler = async (...args: any[]) => {
      const result = await fn(...args);
      traySessions.observeInvoke(channel);
      tapInvoke(channel);
      return result;
    };
    ipcHandlers.set(channel, handler);
    // The interception seam for remote-host routing: a renderer call whose
    // session is owned by a paired remote host is served over RACP-WS; every
    // other call (and every internal invoke, which never reaches this wrapper)
    // runs the existing local handler byte-for-byte unchanged.
    ipcMain.handle(channel, async (event, ...args) =>
      wrap(async () => {
        const router = getBackendRouter?.();
        if (router) {
          const outcome = await router.route(channel, args);
          if (outcome !== ROUTE_LOCAL) return outcome.value;
        }
        if ((channel === IPC.invoke.agentPrompt || channel === IPC.invoke.agentSteer || channel === IPC.invoke.agentQueuePush) &&
            event.sender === getMainWindow()?.webContents && event.senderFrame === event.sender.mainFrame) {
          markComposerReferences(args[0]);
        }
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

  const handleMainWindow = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    ipcHandlers.set(channel, fn);
    handleWithEvent(channel, async (event, ...args) => {
      assertMainWindowSender(event);
      return fn(...args);
    });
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
    handleMainWindow,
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
  registerBrowserCookiesIpc({ registrar, getHost });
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
  registerSessionModelIpc({ registrar, getHost, getSidecar, activeTurns, acquireSessionOperation,
    enrichSession, plugins, isTurnDispatchable, approvedExecutionIdsBySession,
    getTurnFinalization: dependencies.getTurnFinalization, resolveSessionModel: dependencies.resolveSessionModel });
  const { configureHeldSession } = registerSessionConfigureIpc({
    registrar, getHost, getSidecar, activeTurns, plugins, sessionCapabilityContext, enrichSession, acquireSessionOperation,
    modeCatalog: dependencies.modeServices.catalog, getExpertServices: () => dependencies.expertServices ?? null,
  });
  registerSessionIpc({
    requestActivity: () => getAgentHostBridge()?.requests?.activity() ?? {},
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
    getExpertServices: () => dependencies.expertServices ?? null,
    onSessionMoved: (id) => skillScopes.revoke(id),
    cancelSubagentDeliveries: dependencies.subagentContinuations?.cancel,
    onSessionDeleted: (sessionId) => {
      pluginViews.closeContext({ sessionId });
      getAgentHostBridge()?.agentHost.forgetSession(sessionId);
      getAgentHostBridge()?.requests?.forget(sessionId);
      void dependencies.expertServices?.instances.deactivateSession(sessionId).catch(() => undefined);
      void dependencies.expertServices?.confirmations.cancelForSession(sessionId).catch(() => undefined);
      dependencies.continuationCircuitBreaker?.reset(sessionId);
      skillScopes.revoke(sessionId);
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
    applyForegroundCacheWarming,
    applyUpdatePreference: (preference) => updater.setPreference(preference),
    applyUpdateChannel: (channel) => void updater.setChannel(channel),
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
  // The Host returns the authoritative continuation decision after Goal resume.
  registerGoalsIpc({
    registrar,
    getHost,
    continueRun: (sessionId, result) => dependencies.modeServices.runs.continueResumedGoal(sessionId, result),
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
  if (dependencies.expertServices) {
    registerExpertsIpc({
      registrar,
      getHost,
      registry: dependencies.expertServices.registry,
      confirmations: dependencies.expertServices.confirmations,
    });
  }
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
    getComposerSession: (id) => sessionForFiles(getHost, id, getSidecar),
    registrar,
    userMcp,
    refreshUserMcp,
    plugins,
    agentExtensions,
    optionalWorkspaceRoot,
    activeUserSkills,
    disabledBuiltinSkills: runtimeDisabledBuiltinSkills,
    modeSkills: createModeSkillRuntime({ catalog: dependencies.modeServices.catalog, getHost }).catalog,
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
      dependencies.expertServices?.mcp.cancelSessionCalls(sessionId);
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
    turnSkillSources: {
      published: (sessionId, turnId) => skillScopes.published(sessionId, turnId),
      current: (projectPath, binding) => activeUserSkills(projectPath, binding),
    },
    loadComposerTemplatesCached,
    modeRuns: dependencies.modeServices.runs,
    expertServices: dependencies.expertServices,
    continuationCircuitBreaker: dependencies.continuationCircuitBreaker,
    subagentContinuations: dependencies.subagentContinuations,
    onBackgroundWorkDrained: dependencies.onBackgroundWorkDrained,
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
    registerLiveVoiceIpc({ registrar, service: liveCallService, getMainWindow, widget: liveVoiceWidget });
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
  const invokeInternal = async (channel: string, args: readonly unknown[] = []) => {
    const handler = ipcHandlers.get(channel);
    if (!handler) {
      throw Object.assign(new Error(`IPC channel is not available to external agents: ${channel}`), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    return handler(...args);
  };

  registerLanWebUiIpc({
    registrar,
    dataDir,
    browser: browserHost,
    pluginUi: createRemotePluginUi({
      plugins, pluginViews, pluginActiveInProject, currentWorkspacePath, locale: getUpdaterLocale, theme: getPluginPanelTheme,
      readSession: async (id) => {
        const { session } = await getHost()!.call<{ session?: { projectPath?: string | null; worktree?: unknown } | null }>("session.get", { id, messageLimit: 1, contentLimit: 1 });
        return { id, projectPath: session?.projectPath ?? null, isolatedWorktree: Boolean(session?.worktree) };
      },
    }),
    ...(liveCallService && liveRemoteCallers ? { liveVoice: { callers: liveRemoteCallers, service: liveCallService } } : {}),
    getAgentHost: () => getAgentHostBridge()?.agentHost ?? null,
    encryption: {
      isAvailable: () => safeStorage.isEncryptionAvailable(),
      encryptString: (plain) => safeStorage.encryptString(plain),
      decryptString: (buffer) => safeStorage.decryptString(buffer),
    },
    sendToRenderer,
    log: (level, message, data) => logger.app("runtime", level, message, data === undefined ? undefined : { data }),
    workspace: {
      getHost,
      getBridge: () => getAgentHostBridge(),
      invoke: (channel, args) => invokeInternal(channel, args),
      acquireSessionOperation,
      configureHeldSession: async (sessionId, config) => {
        await configureHeldSession(sessionId, config);
        traySessions.observeInvoke(IPC.invoke.sessionConfigure);
        tapInvoke(IPC.invoke.sessionConfigure);
      },
      readCachedModels: async (providerId) => {
        const result: { models: ModelInfo[] } = await invokeInternal(IPC.invoke.providersListModels, [{ providerId, source: "cache" }]);
        return result.models;
      },
      // The same pin-or-default resolution and capabilities the next turn launches with.
      readThinkingTarget: async ({ providerId, modelId }) => {
        const session = { providerId: providerId ?? undefined, modelId: modelId ?? undefined };
        const { providers, defaults } = await sessionCapabilityContext();
        const target = resolveSessionCapabilityTarget(session, providers, defaults);
        if (!target) return null;
        const { supportsReasoning, supportedThinkingLevels } = enrichSession(session, providers, defaults);
        return { providerId: target.provider.id, modelId: target.modelId, supportsReasoning, supportedThinkingLevels,
          defaultThinkingLevel: bindingForModel(target.provider, target.modelId)?.defaultThinkingLevel };
      },
      channels: {
        sessionRename: IPC.invoke.sessionRename,
        projectGroupRename: IPC.invoke.projectGroupRename,
      },
      activeTurns,
    },
  });

  return invokeInternal;
}
