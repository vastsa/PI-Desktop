import type { IpcMain } from "electron";
import type { ActivationScope, ComputerGrantView } from "@pi-desktop/shared";
import type { LiveCallService } from "../live-voice/call-service";
import type { LiveRemoteCallers } from "../live-voice/remote-callers";
import type { LiveVoiceWidget } from "../live-voice/widget-window";
import type { McpOAuthManager } from "../mcp-oauth";
import type { BackendRouter } from "../remote/backend-router";
import type { ModeServices } from "../runtime/mode-services";
import type { createProviderCatalogRuntime } from "../runtime/provider-catalog";
import type { createSessionLaunchRuntime } from "../runtime/session-launch";
import type { SpeechService } from "../services/speech-service";
import type { createTraySessions } from "../tray-sessions";
import type { VoiceService } from "../voice-service";
import type { AgentIpcDependencies } from "./agent-ipc";
import type { AppIpcDependencies } from "./app-ipc";
import type { McpIpcDependencies } from "./mcp-ipc";
import type { PluginIpcDependencies } from "./plugin-ipc";
import type { PluginLauncherIpcDependencies } from "./plugin-launcher-ipc";
import type { PluginUiIpcDependencies } from "./plugin-ui-ipc";
import type { ProviderIpcDependencies } from "./provider-ipc";
import type { ScheduledIpcDependencies } from "./scheduled-ipc";
import type { SessionIpcDependencies } from "./session-ipc";
import type { SessionModelIpcDependencies } from "./session-model-ipc";
import type { SettingsIpcDependencies } from "./settings-ipc";
import type { WindowIpcDependencies } from "./window-ipc";
import type { WorkspaceIpcDependencies } from "./workspace-ipc";

// Only forward the named inputs supplied by the composition root. The registrar
// builds the remaining callbacks locally; adding one must not widen this API.
type ShellInputs =
  Pick<AppIpcDependencies, "getPluginLauncherWindow" | "togglePluginLauncher" | "safeOpenExternal" | "updater"> &
  Pick<WindowIpcDependencies,
    | "getMainWindow" | "getWorkPanelReservationWidth" | "setWorkPanelReservationWidth"
    | "setWorkPanelReservation" | "getWorkPanelChatWidthSetter" | "applyCloseBehavior" | "getCloseBehavior"
    | "markLifecycleDialogRendererReady" | "respondLifecycleDialog" | "markMenuRendererReady"
    | "executeNativeMenuAction" | "isMacosWindowTranslucent"> &
  Pick<WorkspaceIpcDependencies,
    | "isDevelopmentBuild" | "clipboardHistory" | "recordPastedClipboardFiles" | "currentWorkspacePath"
    | "setCurrentWorkspacePath" | "withGitBranch" | "stripWinLongPrefix"> &
  Pick<SettingsIpcDependencies,
    | "testNetworkProxy" | "applyNetworkProxyFromAppSettings" | "currentNetworkProxy"
    | "applyApplicationMenuSettings" | "applyDeveloperMode" | "applyPreventScreenSleep"
    | "applyKeepAwakeWhileRunning" | "applyForegroundCacheWarming">;

type ExtensionInputs =
  Pick<PluginIpcDependencies,
    | "plugins" | "agentExtensions" | "browserHost" | "pluginViews" | "pluginScopes" | "sendToRenderer"> &
  Pick<PluginUiIpcDependencies,
    | "pluginPanels" | "pluginActiveInProject" | "getUpdaterLocale" | "getPluginPanelTheme"
    | "setActivePluginSession" | "settleComposerSuggestion" | "dropPluginFile"> &
  Pick<PluginLauncherIpcDependencies, "localApps" | "openPluginMarket"> &
  Pick<McpIpcDependencies, "userMcp" | "describeError">;

// Use the concrete runtime signatures where a narrower consumer does not need
// the full result (notably session capabilities used by the LAN bridge).
type RuntimeInputs =
  Pick<ReturnType<typeof createProviderCatalogRuntime>,
    | "bindingForModel" | "enrichProvider" | "enrichProviderList" | "listRuntimeProviders"
    | "sessionCapabilityContext" | "enrichSession" | "normalizeSettings" | "validateSettingsWrite"> &
  Pick<ReturnType<typeof createSessionLaunchRuntime>,
    | "refreshUserMcp" | "activeUserSkills" | "activeUserSubagentDocuments" | "disabledBuiltinSubagents"
    | "disabledBuiltinSkills" | "runtimeDisabledBuiltinSkills" | "resolveEffectiveCommandShell"
    | "resolveAgentRuntimeLaunch" | "skillScopes" | "resolveSessionModel"> &
  Pick<ProviderIpcDependencies, "modelsDevCatalog" | "vendorOAuth"> &
  Pick<SessionIpcDependencies, "sessionProjects" | "beginTranscriptRewrite" | "forgetTranscriptRewriteHistory"> &
  Pick<SessionModelIpcDependencies, "getTurnFinalization"> &
  Pick<ScheduledIpcDependencies, "scheduledRunsBySession" | "isQuitting"> &
  Pick<AgentIpcDependencies,
    | "getHost" | "getSidecar" | "getAgentHostBridge" | "logger" | "persistenceOutbox" | "dataDir"
    | "activeTurns" | "completionNoticeTurns" | "recordTurnStart" | "isTurnDispatchable" | "activeTurnUsages"
    | "approvedExecutionIdsBySession" | "claimedExecutionSessions" | "acquireSessionOperation" | "finishTurn"
    | "lockAbortReason" | "finishApprovedExecution" | "dispatchApprovedPlan" | "dispatchExecutionForProposal"
    | "emitAgentEvent" | "setNotificationViewingSessionId" | "expertServices" | "subagentContinuations"> &
  Required<Pick<AgentIpcDependencies,
    "observePersistedUserMessage" | "continuationCircuitBreaker" | "onBackgroundWorkDrained">>;

export type RegisterIpcDependencies = ShellInputs & ExtensionInputs & RuntimeInputs & {
  ipcMain: IpcMain;
  /** Unavailable until remote routing is wired. Internal invokes always stay local. */
  getBackendRouter?: () => BackendRouter | null;
  publishComputerGrant: (grant: ComputerGrantView | null) => void;
  traySessions: ReturnType<typeof createTraySessions>;
  getNotificationViewingSessionId: () => string | null;
  setCacheWarmingViewingSession: (sessionId: string | null) => void;
  rememberPluginScopes: (list: Array<{ id?: string; scope?: ActivationScope }>) => void;
  isDeveloperMode: () => boolean;
  modeServices: ModeServices;
  mcpOAuth?: McpOAuthManager;
  speech: SpeechService;
  voiceService?: VoiceService;
  liveCallService?: LiveCallService;
  liveRemoteCallers?: LiveRemoteCallers;
  liveVoiceWidget?: LiveVoiceWidget;
  restartForStorage: () => void;
};
