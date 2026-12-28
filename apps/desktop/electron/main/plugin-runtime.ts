import {
  readFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  readdirSync,
  realpathSync,
  statSync,
  rmSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { open as openFile } from "node:fs/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { MAX_PLUGIN_BINARY_RESPONSE_BYTES, pluginNetFetch, parseFetchRedirect, type PluginFetchTransport } from "./plugin-net-fetch";
import type { LoadedSkillDocument } from "./skill-document";
import { assertLocalPluginRoot, pluginFsReadOptions, readRemotePluginFiles, type PluginRemoteFilesRead } from "./plugin-remote-files";
import { walkWorkspaceGlob } from "./plugin-fs-glob";
import {
  childExitHex,
  childExitLabel,
  childExitUnsigned,
  PluginCrashSupervisor,
  PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE,
} from "./plugin-crash-supervisor";
export { PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE };
import { readDeclaredAccess, widenedFsScope } from "./plugin-dev-approval";
export { widenedFsScope, readDevPluginDeclaration } from "./plugin-dev-approval";
import { getModuleDirectory } from "./module-path";
import { artifactChannels, invokeArtifact, type ArtifactDependencies } from "./services/plugin-session-artifacts";
import {
  SESSION_WRITE_GRANTS,
  describeSessionWriteProblem,
  resolveSessionScope,
  type SessionAccessScope,
  type SessionAccessVerb,
  type SessionWriteApi,
  type SessionWriteShape,
} from "./plugin-session-access";
import {
  busTopicAllowed,
  isDeniedFsPath,
  isFsPathInScope,
  isValidBusTopic,
  isValidBusTopicPattern,
  isNetSocketUrlAllowedWithGrant,
  isNetUrlAllowedWithGrant,
  matchesBusTopic,
  normalizeFsPath,
  parseNetDomains,
  parseSkillFrontmatter,
  PLUGIN_FS_LIST_MAX_ENTRIES,
  pluginMcpToolKey,
  pluginSkillId,
  pluginThemeId,
  pluginToolName,
  resolveFsAccess,
  resolveMcpRefs,
  isExternalThemeAssetPath,
  normalizeThemeAssetPath,
  sanitizeThemeCss,
  skillIdFromPath,
  themeAssetUrl,
  formatPluginThemeVariables,
  normalizePluginThemeVariableValues,
  validatePluginThemeVariables,
  THEME_ASSET_MAX_BYTES,
  THEME_CSS_MAX_BYTES,
  MAX_WINDOW_CORNER_RADIUS,
  WINDOW_BACKGROUND_COLOR_PATTERN,
  resolvePluginLocalizedString,
  validateManifest,
  validateMcpServer,
  type ClipboardHistoryEntry,
  type PluginActiveSession,
  type PluginSessionDirectory,
  type PluginContextCardInput, type PluginContextCardActionInput,
  type PluginCompleteInput,
  type PluginCompleteResult,
  type PluginFsMode,
  type PluginFsPolicy,
  type PluginFsRule,
  type PluginFsReadOptions,
  type PluginLlmContext,
  type PluginManifest,
  type PluginModelInfo,
  type PluginNativeNotificationInput,
  type PluginNativeNotificationResult,
  type PluginNotificationPermission,
  type PluginNetEgressGrant,
  type PluginProviderOAuthEvent,
  type PluginProviderOAuthPrompt,
  type PluginProviderOAuthRequest,
  type PluginProviderContrib,
  type PluginRevealViewInput,
  type PluginProjectInfo,
  type PluginServiceContrib,
  type PluginSettingContrib,
  type PluginComposerTransformInput,
  type PluginComposerSuggestInput,
  type PluginComposerSuggestResult,
  type PluginComposerClearSuggestionInput,
  PLUGIN_COMPOSER_SUGGESTION_MAX_CHARS,
  PLUGIN_COMPOSER_SUGGESTION_TTL_MS,
  PLUGIN_COMPOSER_SUGGESTION_TTL_MIN_MS,
  PLUGIN_COMPOSER_SUGGESTION_TTL_MAX_MS,
  type PluginSkillContrib,
  type PluginThemeVariableContrib,
  type PluginToolExecContext,
  type PluginViewPlacement,
} from "@pi-desktop/plugin-sdk";
import { contextProviders } from "./runtime/context-providers";
import {
  isAllowedKeybinding,
  isReservedKeybinding,
  normalizeKeybinding,
  type PluginRendererDescriptor,
  type PluginServiceStatus,
  type PluginSettingDefinition,
  type PluginComposerTransformMeta,
  type PluginWorkspaceInfo,
  BUILTIN_SPEECH_PROTOCOL_IDS,
  DEFAULT_FONT_SCALE,
  isBrowserAction,
  type BrowserAction,
  workPanelViews,
  sidebarViews,
} from "@pi-desktop/shared";
import {
  previewFile,
  resolveRealPathForCreateWithinRoot,
  resolveRealPathWithinRoot,
  resolveWithinRoot,
} from "@pi-desktop/host-runtime";
import { pluginChildEnv } from "./child-process-env";
import {
  readThemeAssetBytes,
  resolveAbsoluteThemeAssetPath,
  resolvePackageThemeAssetPath,
  themeAssetGroupWithinBudget,
} from "./plugin-theme-assets.js";
import { desktopDataDir } from "./data-paths";
import { McpServerClient, type McpServerClientOptions } from "./plugin-mcp";
import { PluginRuns, type PluginRunService } from "./plugin-runs";
import { PluginToolInvocations, type PluginToolInvocation } from "./plugin-tool-invocations";
import { pluginWorkspaceForCall, pluginWorkspacePath } from "./plugin-workspace-context";
import { McpCallRegistry } from "./mcp-call-registry";
import {
  RendererCallRelay,
  rendererDescriptorFor,
  resolveRendererSourcePath,
} from "./plugin-renderer-extension";
import { DevPluginWatcher, type DevPluginWatcherDeps } from "./plugin-watcher";
import { parseAllowedExternalUrl } from "./safe-open-external";
import type { PluginAppearance } from "../shared/plugin-panel-chrome";
import type { McpControlController, McpControlInvokeInput } from "./mcp-control";
import {
  PluginSocketError,
  type PluginSocketEvent,
  type PluginWebSocketRegistry,
} from "./plugin-websocket";
import {
  PluginShortcutError,
  type PluginShortcutEntry,
  type PluginShortcutRegistry,
} from "./plugin-shortcut-registry";
import { repairImportedExtensionWrapper } from "./imported-plugin-wrapper";
import {
  type PluginDesktopConsentAnswer,
  PluginDesktopConsentGrants,
  canRememberDesktopConsent,
  normalizeDesktopConsentAnswer,
} from "./plugin-desktop-consent-grants";
import {
  migrateLegacyPromptEnhancementSettings,
  PROMPT_ENHANCEMENT_PLUGIN_ID,
  type LegacyPromptEnhancementSettings,
} from "./plugin-prompt-enhancement-migration";
import type {
  ComposerSuggestionOffer,
  ComposerSuggestionOutcome,
} from "./services/composer-suggestion";

export type RegisteredCommand = {
  id: string;
  title: string;
  category?: string;
  keywords?: string[];
  pluginId: string;
  run: () => Promise<void>;
};

export type RegisteredPluginTool = {
  fullName: string;
  pluginId: string;
  name: string;
  description: string;
  risk?: string;
  mcpPermission?: "mcp.server.local" | "mcp.server.remote";
  schema?: unknown;
  /**
   * Action names that may run in Plan or Goal mode. Omitted or empty
   * means the tool is hidden from the model in those modes (ADR 0211).
   */
  planSafeActions?: readonly string[];
  execute: (
    args: unknown,
    ctx?: Omit<PluginToolExecContext, "log"> & { background?: boolean; beforeDispatch?: () => void },
  ) => Promise<unknown>;
};

/**
 * A skill document a plugin taught the agent (spec 07 §3). Only the metadata
 * travels into the system prompt; the body is loaded on demand by the model.
 */
/**
 * One ExtensionAPI module a plugin contributes (spec 07-plugins/16). The
 * module runs inside the agent sidecar; this record only says where it is
 * and which plugin owns it.
 */
export type RegisteredAgentExtension = {
  /** Realpath of the module; stable identity for the sidecar and diagnostics. */
  id: string;
  pluginId: string;
  pluginName: string;
  /** Absolute module path inside the plugin directory. */
  entry: string;
  root: string;
};

export type RegisteredPluginSkill = {
  /** `<pluginId>/<skillId>` — what the model passes to the Skill tool. */
  id: string;
  pluginId: string;
  skillId: string;
  name: string;
  description: string;
  /** Absolute path to the skill document inside the plugin directory. */
  path: string;
  bytes: number;
};

/**
 * A theme a plugin contributed (spec 07 §3). The CSS is read and sanitized once
 * at load time; the renderer injects the stored text verbatim.
 */
export type RegisteredPluginTheme = {
  /** `plugin:<pluginId>:<themeId>` — the value stored in `AppSettings.theme`. */
  id: string;
  pluginId: string;
  themeId: string;
  label: string;
  /** Palette the overrides layer on; drives `data-theme` in the renderer. */
  base: "light" | "dark";
  css: string;
  /** Host-generated declarations from manifest-validated variable values. */
  variablesCss?: string;
  /**
   * Native window background while this theme is selected, per resolved
   * palette. Absent unless the plugin declared it and holds
   * `ui.window.appearance` (ADR 0248).
   */
  windowBackground?: { light?: string; dark?: string };
  windowCornerRadius?: number;
};

export type PluginPanelRequest = {
  pluginId: string;
  title: string;
  width: number;
  height: number;
  htmlPath: string;
  locale?: string;
  theme?: "light" | "dark";
  /**
   * `"panel"` (default) keeps the 46px host drag band and its capsule.
   * `"widget"` is the transparent floating placement: no band, no capsule, a
   * whole-window drag map, and a host context menu instead of the capsule.
   */
  shape?: "panel" | "widget";
  /** Floating widget placement only: keep the surface above other windows. */
  alwaysOnTop?: boolean;
  /** Overrides the per-shape default: panels are resizable, widgets are not. */
  resizable?: boolean;
  /** The plugin's egress allowlist; the panel session is confined to it. */
  netDomains?: readonly string[];
  /** The install-time `net.anyHost` grant lifts the panel's allowlist too. */
  netAnyHost?: boolean;
  /** Allows the isolated panel to request microphone audio, never camera access. */
  allowMicrophone?: boolean;
  /** Development panels show the host drag-band reminder in their chrome. */
  development?: boolean;
};

export type PluginPanelBridgeContext = {
  /** Web contents identity supplied by the Main IPC handler. */
  senderId?: number;
  /** Absolute path recorded by the panel preload for a real drop gesture. */
  droppedPath?: string;
  /**
   * Set by the host when the calling bridge call began inside a trusted user
   * gesture.
   */
  userGesture?: boolean;
};

/** Transport to one plugin host process (ADR 0008). */
export type PluginProcessHandle = {
  postMessage: (message: unknown) => void;
  onMessage: (handler: (message: any) => void) => void;
  onExit: (handler: (code: number) => void) => void;
  onLog?: (handler: (level: string, message: string) => void) => void;
  kill: () => void;
};

export type PluginProcessSpawner = (options: {
  pluginId: string;
  entry: string;
  pluginPath: string;
}) => PluginProcessHandle | Promise<PluginProcessHandle>;

/** One file access the plugin asked for and the manifest does not cover. */
export type PluginFsConsentRequest = {
  pluginId: string;
  pluginName: string;
  mode: PluginFsMode;
  /** Root-relative path, as the user would recognize it. */
  path: string;
  /** Absolute path, for the dialog's detail line. */
  fullPath: string;
  /** Set when the plugin tripped the delete rate brake rather than the scope. */
  reason?: "scope" | "rate";
};

/**
 * `session` grants the containing directory for the rest of the run.
 * A delete is never offered anything more durable than that.
 */
export type PluginFsConsentAnswer = "once" | "session" | "deny";

/** One dangerous desktop operation a plugin asked the host to run. */
export type PluginDesktopConsentRequest = {
  pluginId: string;
  pluginName: string;
  /** Operation id from the shared controller catalog, e.g. `session/delete`. */
  operation: string;
  /** Catalog description of the operation, for the dialog. */
  description: string;
  /** Positional arguments as the plugin supplied them (secret-stripped later). */
  args: unknown[];
  /** Whether the dialog may offer "Allow until quit" for this operation. */
  offerSession?: boolean;
};

export type { PluginDesktopConsentAnswer };

export type PluginHostServices = {
  getWorkspacePath: () => string | null;
  /**
   * The workspace plus the project group behind it, when the caller can supply
   * it. Additive: `workspace.get` falls back to `getWorkspacePath` alone.
   */
  getWorkspaceInfo?: (workspacePath?: string | null) => PluginWorkspaceInfo | null;
  /** Durable project metadata only; unavailable hosts resolve to an empty list. */
  listProjects?: () => Promise<PluginProjectInfo[]>;
  /**
   * The project the tool session behind this call belongs to, when the host
   * tracks one. Additive: an fs call falls back to `getWorkspacePath` -- the
   * visible workspace -- for a panel call or an unknown session.
   */
  getWorkspacePathForSession?: (sessionId: string) => string | null;
  /** Authoritative durable session metadata for desktop-control scope checks. */
  resolveSessionProjectPath?: (sessionId: string) => Promise<string | null>;
  /**
   * Whether a plugin's activation scope covers `projectPath` — the same
   * project-aware check the UI surfaces apply (#2377). Optional so a headless
   * test host without scope records keeps every plugin global.
   */
  pluginActiveInProject?: (pluginId: string, projectPath: string | null | undefined) => boolean;
  readRemoteWorkspaceFiles?: PluginRemoteFilesRead;
  /** The set of `contributes.agentExtensions` modules changed (load/unload). */
  agentExtensionsChanged?: () => void;
  getLocale?: () => string;
  getAppVersion?: () => string;
  /** Legacy host-owned prompt enhancement settings, used only for one-time migration. */
  getLegacyPromptEnhancementSettings?: () =>
    | LegacyPromptEnhancementSettings
    | null
    | undefined
    | Promise<LegacyPromptEnhancementSettings | null | undefined>;
  /**
   * The appearance the host is currently showing (palette, language, active
   * plugin theme). Panels and plugin processes read it through `app.getAppearance`;
   * the host broadcasts `appearance:changed` to open panels, docked views, and
   * loaded plugin processes when it changes (ADR 0280). Workspace switches push
   * `workspace:changed` the same way.
   */
  getAppearance?: () => PluginAppearance;
  /**
   * Persist and apply `AppSettings.theme`. Used by `pi.app.setTheme` so a
   * plugin panel can switch the shell theme without opening Settings.
   */
  setThemePreference?: (theme: string) => Promise<void>;
  /**
   * Broadcast that this plugin's contributed themes changed (runtime upsert /
   * remove). Host should notify the renderer and refresh panel appearance.
   */
  onPluginThemesChanged?: (pluginId: string) => void;
  onPluginSettingsChanged?: (pluginId: string) => void; refreshContextCard?: (loaded: LoadedPlugin, id: unknown, sessionId: unknown) => void;
  showToast: (message: string, level?: "info" | "warn" | "error") => void;
  notify: (input: { title: string; body?: string }) => void;
  getNotificationPermission: () => PluginNotificationPermission | Promise<PluginNotificationPermission>;
  requestNotificationPermission: () => Promise<PluginNotificationPermission>;
  showNativeNotification: (
    input: PluginNativeNotificationInput,
  ) => Promise<PluginNativeNotificationResult>;
  openExternal: (url: string) => Promise<void>;
  /** Host-rendered prompts for an active provider OAuth login. */
  providerOAuthPrompt?: (
    pluginId: string,
    loginId: string,
    input: PluginProviderOAuthPrompt,
  ) => Promise<string>;
  /** Host-rendered, non-secret progress for an active provider OAuth login. */
  providerOAuthNotify?: (
    pluginId: string,
    loginId: string,
    event: PluginProviderOAuthEvent,
  ) => Promise<void>;
  /** Open one already-authorized file with the OS-associated application. */
  openPath: (fullPath: string) => Promise<void>;
  /** Open one already-authorized HTML file in the bundled work-panel Browser. */
  openInBrowser?: (fullPath: string) => Promise<void>;
  /** Reveal one already-authorized file in the OS file manager. */
  revealPath?: (fullPath: string) => Promise<void>;
  readClipboard: () => Promise<string>;
  writeClipboard: (text: string) => Promise<void>;
  readClipboardHistory: () => Promise<ClipboardHistoryEntry[]>;
  openPanel: (request: PluginPanelRequest) => Promise<void>;
  closePanel: (pluginId: string) => Promise<void>;
  /** Single-hop transport; the runtime owns redirect and timeout policy. */
  fetch?: PluginFetchTransport;
  /** The reviewed desktop operation controller shared with MCP. */
  desktopControl?: McpControlController;
  /** Blocking consent for plugin-originated desktop-control operations. */
  confirmDesktopControl?: (
    request: PluginDesktopConsentRequest,
  ) => Promise<boolean | PluginDesktopConsentAnswer>;
  audit?: (entry: Record<string, unknown>) => void;
  /** Blocking consent for out-of-scope file access. */
  confirmFsAccess?: (request: PluginFsConsentRequest) => Promise<PluginFsConsentAnswer>;
  /** Move a path to the OS trash. */
  trashItem?: (fullPath: string) => Promise<void>;
  /** Native directory picker backing the `userSelected` root. */
  pickDirectory?: (request: { pluginId: string; pluginName: string }) => Promise<string | null>;
  /** Controlled per-session Expert state broker (`experts.state.*`). */
  handleExpertStateCall?: (pluginId: string, api: string, args: unknown[]) => Promise<unknown>;
  protectedPaths?: () => readonly string[];
  /** Overrides the forked host-process entry; tests point this at the source file. */
  hostEntry?: string;
  /** Overrides how a plugin host process is created; defaults to Electron utilityProcess. */
  spawnProcess?: PluginProcessSpawner;
  /**
   * Real-time sockets. Like the shortcut registry this is host-owned, so the
   * egress allowlist, the bounds and the release path are all decided in the
   * runtime rather than by plugin code.
   */
  pluginSockets?: PluginWebSocketRegistry;
  /** Transport overrides for plugin-declared MCP servers; tests inject stubs. */
  mcp?: Pick<
    McpServerClientOptions,
    "spawnImpl" | "fetchImpl" | "connectTimeoutMs" | "callTimeoutMs" | "discoveryTimeoutMs"
  >;
  /**
   * System-wide accelerators for plugins. The registry owns the platform's
   * `globalShortcut`; the runtime only routes plugin calls into it, so plugin
   * code can never register or fire another plugin's shortcut.
   */
  pluginShortcuts?: PluginShortcutRegistry;
  /** Fired when a plugin host process dies on its own (crash, OOM, hard exit). */
  onPluginCrash?: (info: {
    pluginId: string;
    name: string;
    /** Unsigned process exit code, matching the human-readable crash detail. */
    exitCode: number;
    /** Hex form for Windows hard-fault codes, when applicable. */
    exitCodeHex?: string;
    /** Present when the host exited because the main process stopped answering pings. */
    reason?: "parent-unresponsive";
  }) => void;
  /** Fired after a host that gave up on a stalled parent is reloaded. */
  onPluginRecovered?: (info: {
    pluginId: string;
    name: string;
    attempt: number;
  }) => Promise<void> | void;
  /** Fired when a resident service changes supervision state. */
  onServiceChange?: (status: PluginServiceStatus) => void;
  /** Fired after a development plugin was reloaded from disk, or failed to. */
  onPluginReloaded?: (info: {
    pluginId: string;
    name: string;
    ok: boolean;
    message?: string;
  }) => Promise<void> | void;
  /** Work-panel guest + CDP, gated by `browser.cdp` in the runtime. */
  browser?: {
    reveal: (sessionId?: string) => Promise<void>;
    navigate: (
      input: { url?: string; path?: string },
      sessionId?: string,
      tabId?: string,
    ) => Promise<unknown>;
    action: (action: BrowserAction, sessionId?: string, tabId?: string) => void;
    setAudioMutedFromChrome: (senderId: number | undefined, payload?: Record<string, unknown>) => { ok: boolean };
    setBounds: (pluginId: string, hole: unknown) => unknown;
    setVisible: (pluginId: string, visible: boolean) => void;
    getState: (sessionId?: string, tabId?: string) => unknown;
    openExternal: (sessionId?: string, tabId?: string) => void;
    snapshot: (sessionId?: string, tabId?: string) => Promise<unknown>;
    screenshot: (
      input?: { fullPage?: boolean },
      sessionId?: string,
      tabId?: string,
    ) => Promise<unknown>;
    click: (uid: string, sessionId?: string, tabId?: string) => Promise<void>;
    fill: (uid: string, text: string, sessionId?: string, tabId?: string) => Promise<void>;
    evaluate: (expression: string, sessionId?: string, tabId?: string) => Promise<unknown>;
    console: (
      limit?: number,
      sessionId?: string,
      tabId?: string,
    ) => Promise<{ messages: unknown[] }>;
    cdp: (method: string, params?: unknown, sessionId?: string, tabId?: string) => Promise<unknown>;
  };
  onPluginUnload?: (pluginId: string) => void;
  listModels?: () => Promise<PluginModelInfo[]>;
  getSessionContext?: (sessionId: string, stripToolName?: string) => Promise<PluginLlmContext>;
  runAgent?: PluginRunService;
  complete?: (input: PluginCompleteInput & {
    sessionId?: string;
    stripToolName?: string;
    signal?: AbortSignal;
  }) => Promise<PluginCompleteResult>;
  session?: {
    list: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    get: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    listMessages: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    getAutoTitleContext: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    setAutoTitle: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    import: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    importBatch: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    rename: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    delete: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    appendMessage: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    replaceMessages: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    deleteMessage: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
    truncateFrom: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
  };
  getActiveSession?: () => PluginActiveSession | null;
  artifacts?: ArtifactDependencies;
  getActiveDirectory?: (pluginId: string) => Promise<PluginSessionDirectory | null>;
  /**
   * Whether a plugin's contributions still apply to the shell's current
   * project. The same scope check every view IPC applies, so a project-scoped
   * plugin cannot read or reveal a session it is inactive in.
   */
  isPluginActiveInProject?: (pluginId: string) => boolean;
  /**
   * Ask the shell to show one of this plugin's views: a work panel tab in the
   * session's work panel, or a sidebar page in the center area. The runtime
   * has already resolved the view, the placement, the scope and a stale
   * session.
   */
  revealView?: (request: {
    pluginId: string;
    viewId: string;
    placement: PluginViewPlacement;
    sessionId: string | null;
    location: string | null;
    userGesture?: boolean;
  }) => Promise<void>;
  /**
   * `pi.composer.suggest`: hand one line to the shell that owns the composer.
   * The runtime already checked the permission and shaped the text; the shell
   * says whether it went on screen, because only it knows the draft.
   */
  suggestComposer?: (offer: ComposerSuggestionOffer) => Promise<ComposerSuggestionOutcome>;
  /** `pi.composer.clearSuggestion`: drop this plugin's own line. */
  clearComposerSuggestion?: (pluginId: string, sessionId?: string) => void;
  getComposerSuggestionTarget?: (pluginId: string, input: unknown) => Promise<string | null>;
  suggestComposerCandidates?: (pluginId: string, input: unknown) => Promise<PluginComposerSuggestResult>;
  project?: {
    create: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
  };
  /** Read-only completed-turn facts served by host-core's usage domain. */
  usage?: {
    listTurns: (pluginId: string, input: Record<string, unknown>) => Promise<unknown>;
  };
};

export type PluginOAuthProvider = {
  pluginId: string;
  runtimeId: string;
  contributionId: string;
  providerId: string;
  name: string;
  loginLabel?: string;
  isSubscription: boolean;
};

/** Host APIs a plugin process may reach. Anything else does not exist (spec 04 §2). */
// #2377: desktop.control session reads that reveal which sessions exist are
// activation-scope boundaries, like `session.getActive` and the #1754 event
// fan-out. `session/list` is filtered to in-scope sessions; the targeted reads
// are refused when the target session belongs to an out-of-scope project.
const SESSION_LIST_DESKTOP_OPERATION = "session/list";
const SESSION_READ_DESKTOP_OPERATIONS = new Set([
  SESSION_LIST_DESKTOP_OPERATION,
  "session/get",
  "session/listMessages",
]);

/** The single session a targeted session read names, when its args carry one. */
function desktopSessionTargetId(args: readonly unknown[]): string | undefined {
  const first = args[0];
  if (!first || typeof first !== "object" || Array.isArray(first)) return undefined;
  const record = first as Record<string, unknown>;
  const raw = record.sessionId ?? record.id;
  return typeof raw === "string" ? raw : undefined;
}

const HOST_API_ALLOWLIST = new Set([
  "app.getVersion",
  "app.getLocale",
  "app.getAppearance",
  "app.getCapabilities",
  "app.setTheme",
  "themes.upsert",
  "themes.remove",
  "themes.list",
  "themes.setVariables",
  "plugin.getSettings",
  "plugin.setSettings",
  "plugin.getDataPath",
  "ui.revealView",
  "composer.suggest",
  "composer.clearSuggestion",
  "composer.getSuggestionTarget",
  "composer.suggestCandidates",
  "ui.openPanel",
  "ui.closePanel",
  "ui.showToast",
  "ui.notify",
  "ui.getNotificationPermission",
  "ui.requestNotificationPermission",
  "ui.showNativeNotification",
  "desktop.listOperations",
  "desktop.invoke",
  "workspace.get",
  "projects.list",
  "fs.readText",
  "fs.stat",
  "fs.readRange",
  "fs.readPreview",
  "fs.openDefault",
  "fs.openInBrowser",
  "fs.reveal",
  "fs.writeText",
  "fs.glob",
  "fs.list",
  "fs.remove",
  "fs.requestDirectory",
  "clipboard.readText",
  "clipboard.writeText",
  "clipboard.getHistory",
  "shell.openExternal",
  "net.fetch",
  "net.getCapabilities",
  "bus.publish",
  "bus.subscribe",
  "bus.unsubscribe",
  "browser.reveal",
  "browser.navigate",
  "browser.action",
  "browser.setBounds",
  "browser.setVisible",
  "browser.getState",
  "browser.openExternal",
  "browser.snapshot",
  "browser.screenshot",
  "browser.click",
  "browser.fill",
  "browser.evaluate",
  "browser.console",
  "net.websocket.connect",
  "net.websocket.send",
  "net.websocket.close",
  "audio.getInputDevices",
  "audio.openInput",
  "audio.closeInput",
  "audio.getCaptureState",
  "audio.onInputFrame",
  "audio.offInputFrame",
  "audio.openOutput",
  "audio.writeOutput",
  "audio.stopOutput",
  "audio.closeOutput",
  "browser.cdp",
  "models.list",
  "session.getActive",
  ...artifactChannels,
  "session.getActiveDirectory",
  "session.getLlmContext",
  "session.getAutoTitleContext",
  "session.setAutoTitle",
  "session.list",
  "session.get",
  "session.listMessages",
  "session.import",
  "session.importBatch",
  "session.rename",
  "session.delete",
  "session.appendMessage",
  "session.replaceMessages",
  "session.deleteMessage",
  "session.truncateFrom",
  "usage.listTurns",
  "agent.complete",
  "agent.run",
  "providers.oauth.prompt",
  "providers.oauth.notify",
  "keyboard.registerGlobalShortcut",
  "keyboard.unregisterGlobalShortcut",
  "keyboard.listGlobalShortcuts",
]);

/** Load must finish (module eval + onLoad) inside this budget. */
const PLUGIN_LOAD_TIMEOUT_MS = 15_000;
/** Lifecycle hooks time out per spec 05 §3. */
const PLUGIN_HOOK_TIMEOUT_MS = 5_000;
/**
 * The unload hook gets a shorter budget on quit than it does on an explicit
 * unload: the user has asked the app to close, and no plugin's cleanup is worth
 * holding that window open for the full hook timeout.
 */
const PLUGIN_SHUTDOWN_HOOK_TIMEOUT_MS = 1_500;
/** Ceiling for tearing every plugin down, however many are loaded. */
const PLUGIN_DISPOSE_ALL_TIMEOUT_MS = 3_000;
/** Command palette invocations are user-facing; fail fast. */
const PLUGIN_COMMAND_TIMEOUT_MS = 30_000;
/** Kept under host-core's 120s tool budget so the plugin-side error wins. */
const PLUGIN_TOOL_TIMEOUT_MS = 110_000;
/** User-invoked Composer transforms share the bounded plugin tool budget. */
const PLUGIN_COMPOSER_TRANSFORM_TIMEOUT_MS = PLUGIN_TOOL_TIMEOUT_MS;
const MAX_COMPOSER_TRANSFORM_TEXT_LENGTH = 100_000;
/** Side completions sit under the plugin tool budget (ADR 0174). */
export const PLUGIN_COMPLETE_TIMEOUT_MS = 90_000;
/** Fixed panel operations are user-facing and must not hang the renderer. */
const PLUGIN_PANEL_TIMEOUT_MS = 30_000;
/** OAuth login may wait for browser or device approval by the user. */
const PLUGIN_PROVIDER_OAUTH_TIMEOUT_MS = 5 * 60_000;
const PANEL_SKILL_CHANNELS = new Set([
  "skill.list",
  "skill.read",
  "skill.create",
  "skill.update",
  "skill.remove",
  "skill.setEnabled",
]);
/** A plugin may teach at most this many skills; the rest are ignored. */
const MAX_SKILLS_PER_PLUGIN = 32;

/**
 * The delay a response advertises, verbatim — the value a plugin has to parse
 * itself. `retry-after-ms` wins over `retry-after`, the same precedence the
 * runtime's provider retry uses.
 */
function retryAfterHeader(headers: Record<string, string>): string | undefined {
  let seconds: string | undefined;
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower === "retry-after-ms") return value;
    if (lower === "retry-after") seconds ??= value;
  }
  return seconds;
}

/**
 * The audit entry for one completed `pi.net.fetch`. The response itself is
 * passed to the plugin untouched, so the entry reports the upstream status
 * verbatim: a 4xx/5xx is a failed call (`ok: false`), and that failed call
 * records the delay it advertised instead of a bare `429`. The host never
 * retries the plugin's request — retry and backoff are the plugin's own policy
 * (`docs/spec/07-plugins/03-plugin-api.md` §7) — so this is observability, not
 * a behaviour change: no field beyond these, and never a header set or a body.
 */
function netFetchAuditEntry(
  pluginId: string,
  url: string,
  status: number,
  headers: Record<string, string>,
): Record<string, unknown> {
  const retryAfter = status < 400 ? undefined : retryAfterHeader(headers);
  return {
    pluginId,
    api: "net.fetch",
    ok: status < 400,
    ts: Date.now(),
    url,
    status,
    ...(retryAfter === undefined ? {} : { retryAfter }),
  };
}

/** Skill documents above this size are refused (prompt budget, not disk). */
const MAX_SKILL_BYTES = 128 * 1024;
/** Catalog lines stay short — the body carries the detail. */
const MAX_SKILL_DESCRIPTION_CHARS = 240;
/**
 * Theme ids accepted by `pi.themes.upsert` / `contributes.themes[].id`.
 * Namespaced form `plugin:<pluginId>:<themeId>` is built by `pluginThemeId`.
 */
const THEME_LOCAL_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const THEME_VARIABLES_SETTINGS_KEY = "__pi_themeVariables";
/** A plugin may bring at most this many MCP servers. */
const MAX_MCP_SERVERS_PER_PLUGIN = 8;
/** A plugin may keep at most this many resident services alive. */
const MAX_SERVICES_PER_PLUGIN = 4;
/** A resident service starts inside the hook budget or is marked failed. */
const SERVICE_START_TIMEOUT_MS = PLUGIN_HOOK_TIMEOUT_MS;

/** Bus payloads are messages, not file transfers. */
const MAX_BUS_PAYLOAD_BYTES = 64 * 1024;
/** A plugin may hold at most this many live subscriptions. */
const MAX_BUS_SUBSCRIPTIONS_PER_PLUGIN = 16;
/** Publish budget per plugin, so a hot loop cannot flood every other plugin. */
const MAX_BUS_PUBLISH_PER_WINDOW = 100;
const BUS_RATE_WINDOW_MS = 10_000;
/**
 * Delete budget per plugin per window. `recursive: false` does not bound the
 * blast radius on its own -- a glob followed by a loop of single-file removes
 * empties a workspace just as well as `rm -rf` does. Past the budget the user
 * is asked, which is what tells a cleanup routine apart from a wipe.
 */
export const MAX_DELETES_PER_WINDOW = 50;
const DELETE_RATE_WINDOW_MS = 60_000;
/** Side completions spend user quota; keep a tight rolling brake. */
export const MAX_COMPLETES_PER_WINDOW = 8;
const COMPLETE_RATE_WINDOW_MS = 60_000;
export const MAX_COMPLETE_SYSTEM_CHARS = 32 * 1024;
export const MAX_COMPLETE_MESSAGE_CHARS = 200_000;
/** Kept from the pre-scope implementation: a listing is not a search index. */
const MAX_GLOB_MATCHES = 500;
/** Maximum bytes one plugin range call may cross the broker with. */
const MAX_FS_READ_RANGE_BYTES = 8 * 1024 * 1024;
/**
 * Longest subject `ui.revealView` carries into a view. It travels in a query
 * parameter and an IPC frame, so it is bounded like every other free-form
 * string a plugin hands the host.
 */
const MAX_VIEW_LOCATION_CHARS = 8 * 1024;
/** Directories `pi.fs.glob` never walks into; they are noise and are denied anyway. */
const GLOB_SKIP_DIRS = new Set([".git", "node_modules", ".venv", "__pycache__"]);
/** Entries in one plugin's write ledger; oldest are dropped past this. */
const MAX_WRITE_LEDGER_ENTRIES = 2000;
/** Host-owned file inside the plugin's data dir; the plugin API cannot reach it. */
const WRITE_LEDGER_FILE = "fs-write-ledger.json";

type PendingCall = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type LoadedPlugin = {
  sessionContextKey?: string;
  sessionContextGeneration?: number;
  manifest: PluginManifest;
  runtimeId: string;
  path: string;
  development: boolean;
  permissions: Set<string>;
  /** Effective file scope, after legacy permission names are folded in. */
  fsPolicy: PluginFsPolicy;
  /** Legacy fs permission names this plugin still declares, for the UI notice. */
  legacyFs: string[];
  /** Directory the user picked for this plugin's `userSelected` root, if any. */
  userRoot?: string;
  /** Timestamps of recent deletes, backing the rate brake. */
  deletes: number[];
  /** Memory-only grants created by a real panel drop gesture. */
  dropGrants: Map<string, { fullPath: string; requestPath: string }>;
  child?: PluginProcessHandle;
  /** MCP clients created for this generation, closed only with their owner. */
  mcpClients: McpServerClient[];
  pending: Map<string, PendingCall>;
  nextCallId: number;
  disposing: boolean;
  ready: boolean;
};

type PluginApiError = Error & { code?: string };


function apiError(code: string, message: string): PluginApiError {
  const err = new Error(message) as PluginApiError;
  err.code = code;
  return err;
}

/**
 * Error code one host API call answers with. Host services classify their own
 * failures as `errorCode` (agent-runtime, host-core) while this runtime's own
 * refusals carry `code`; the broker forwards whichever is present so a plugin
 * can branch on the same documented code the app uses instead of reading every
 * service failure as a generic one. Every other host boundary reads the same
 * precedence — `data.errorCode`, then `errorCode`, then `code`.
 */
function pluginCallErrorCode(error: unknown): string {
  const candidate = error as
    | { code?: string; errorCode?: string; data?: { errorCode?: string } }
    | null
    | undefined;
  return (
    candidate?.data?.errorCode ??
    candidate?.errorCode ??
    candidate?.code ??
    "PLUGIN_API_FAILED"
  );
}

function pluginActionEnum(schema: unknown): readonly string[] | null {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return null;
  const properties = (schema as { properties?: unknown }).properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return null;
  const action = (properties as Record<string, unknown>).action;
  if (!action || typeof action !== "object" || Array.isArray(action)) return null;
  const enumValue = (action as { enum?: unknown }).enum;
  if (!Array.isArray(enumValue)) return null;
  const values: string[] = [];
  for (const entry of enumValue) {
    if (typeof entry !== "string") return null;
    values.push(entry);
  }
  return values;
}

/**
 * Normalize and validate a plugin tools `planSafeActions` declaration
 * (ADR 0211). Every entry must be a string and, when the schema carries an
 * `action` enum, must be one of that enum. The validation here is the
 * final defense in depth: the runtime normally hides unsafe tools from the
 * model in Plan mode, but a stray call must still be rejected.
 */
function normalizePlanSafeActions(
  raw: unknown,
  schema: unknown,
  toolName: string,
): readonly string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw apiError(
      "INVALID_ARGUMENT",
      `plugin tool ${toolName} planSafeActions must be a string array`,
    );
  }
  const cleaned: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !entry) {
      throw apiError(
        "INVALID_ARGUMENT",
        `plugin tool ${toolName} planSafeActions entries must be non-empty strings`,
      );
    }
    if (cleaned.includes(entry)) continue;
    cleaned.push(entry);
  }
  const actionEnum = pluginActionEnum(schema);
  if (actionEnum) {
    const actionSet = new Set(actionEnum);
    for (const action of cleaned) {
      if (!actionSet.has(action)) {
        throw apiError(
          "INVALID_ARGUMENT",
          `plugin tool ${toolName} planSafeActions entry ${action} is not in the schema action enum`,
        );
      }
    }
  }
  return cleaned;
}

const PLUGIN_SESSION_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
const PLUGIN_SESSION_MAX_CONTENT_BYTES = 512 * 1024;
const PLUGIN_SESSION_MAX_TOOL_VALUE_BYTES = 256 * 1024;
const PLUGIN_SESSION_MAX_JSON_DEPTH = 8;
const PLUGIN_SESSION_RFC3339 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function pluginSessionJsonDepth(value: unknown): number {
  if (Array.isArray(value)) {
    return 1 + Math.max(0, ...value.map(pluginSessionJsonDepth));
  }
  if (value && typeof value === "object") {
    return 1 + Math.max(0, ...Object.values(value).map(pluginSessionJsonDepth));
  }
  return 1;
}

function pluginSessionJsonBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? Number.POSITIVE_INFINITY : new TextEncoder().encode(serialized).byteLength;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function validatePluginSessionPayload(input: unknown, kind: "import" | "batch" | "other"): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw apiError("INVALID_PARAMS", "session input must be an object");
  }
  if (pluginSessionJsonBytes(input) > PLUGIN_SESSION_MAX_PAYLOAD_BYTES) {
    throw apiError("LIMIT_EXCEEDED", "session payload exceeds 32 MiB");
  }
  if (pluginSessionJsonDepth(input) > PLUGIN_SESSION_MAX_JSON_DEPTH) {
    throw apiError("LIMIT_EXCEEDED", "session JSON depth exceeds 8");
  }
  if (kind === "other") return;
  const value = input as Record<string, unknown>;
  const entries = kind === "batch" ? value.sessions : [value];
  if (!Array.isArray(entries)) throw apiError("INVALID_PARAMS", "sessions must be an array");
  if (kind === "batch" && entries.length > 100) {
    throw apiError("LIMIT_EXCEEDED", "session batch exceeds 100 items");
  }
  if (kind === "import" && entries.length > 1) {
    throw apiError("INVALID_PARAMS", "session import accepts one item");
  }
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw apiError("INVALID_PARAMS", "session item must be an object");
    }
    const item = entry as Record<string, unknown>;
    const title = typeof item.title === "string" ? item.title : "";
    const externalId = typeof item.externalId === "string" ? item.externalId : "";
    if (!title || [...title].length > 200) throw apiError("LIMIT_EXCEEDED", "title is invalid");
    if (!externalId || [...externalId].length > 256) {
      throw apiError("LIMIT_EXCEEDED", "externalId is invalid");
    }
    const createdAt = typeof item.createdAt === "string" ? item.createdAt : "";
    const updatedAt = typeof item.updatedAt === "string" ? item.updatedAt : "";
    const createdMs = Date.parse(createdAt);
    const updatedMs = Date.parse(updatedAt);
    if (!PLUGIN_SESSION_RFC3339.test(createdAt) || Number.isNaN(createdMs)) {
      throw apiError("INVALID_PARAMS", "createdAt must be RFC3339");
    }
    if (!PLUGIN_SESSION_RFC3339.test(updatedAt) || Number.isNaN(updatedMs)) {
      throw apiError("INVALID_PARAMS", "updatedAt must be RFC3339");
    }
    if (createdMs > updatedMs) throw apiError("INVALID_PARAMS", "createdAt is after updatedAt");
    if (!Array.isArray(item.messages) || item.messages.length > 2000) {
      throw apiError("LIMIT_EXCEEDED", "messages must contain at most 2000 items");
    }
    let previous = Number.NEGATIVE_INFINITY;
    for (const message of item.messages) {
      if (!message || typeof message !== "object" || Array.isArray(message)) {
        throw apiError("INVALID_PARAMS", "message must be an object");
      }
      const row = message as Record<string, unknown>;
      if (!["user", "assistant", "tool"].includes(String(row.role))) {
        throw apiError("INVALID_PARAMS", "message role is invalid");
      }
      if (typeof row.content !== "string" || new TextEncoder().encode(row.content).byteLength > PLUGIN_SESSION_MAX_CONTENT_BYTES) {
        throw apiError("LIMIT_EXCEEDED", "message content exceeds 512 KiB");
      }
      const messageAt = typeof row.createdAt === "string" ? row.createdAt : "";
      const messageMs = Date.parse(messageAt);
      if (!PLUGIN_SESSION_RFC3339.test(messageAt) || Number.isNaN(messageMs) || messageMs < previous) {
        throw apiError("INVALID_PARAMS", "message timestamps must be monotonic RFC3339 values");
      }
      previous = messageMs;
      if (row.role === "tool") {
        if (!row.toolName || !row.toolCallId || !["success", "error"].includes(String(row.toolStatus))) {
          throw apiError("INVALID_PARAMS", "tool message fields are invalid");
        }
        for (const field of ["toolArgs", "toolResult"]) {
          if (row[field] !== undefined && pluginSessionJsonBytes(row[field]) > PLUGIN_SESSION_MAX_TOOL_VALUE_BYTES) {
            throw apiError("LIMIT_EXCEEDED", `${field} exceeds 256 KiB`);
          }
        }
      }
    }
  }
}

function normalizePluginSessionInput(
  input: unknown,
  kind: "import" | "batch" | "other",
): Record<string, unknown> {
  validatePluginSessionPayload(input, kind);
  return { ...(input as Record<string, unknown>) };
}

/**
 * Bound one message-level write payload (ADR 0339).
 *
 * The policy lives in `plugin-session-access` so it can be tested without a
 * plugin host; this wrapper only turns a problem into the broker's own error and
 * strips a scope the plugin must never set for itself.
 */
function normalizePluginMessageWriteInput(
  input: unknown,
  shape: SessionWriteShape,
): Record<string, unknown> {
  const rejected = describeSessionWriteProblem(input, shape);
  if (rejected) throw apiError(rejected.code, rejected.message);
  const record = { ...(input as Record<string, unknown>) };
  // A plugin never chooses its own scope: the gateway sets it from the grants.
  delete record.scope;
  return record;
}

/** Longest session or turn id a plugin may name, matching the host's own bound. */
const MAX_SESSION_ID_CHARS = 128;

/**
 * One line of suggestion text, in the form the composer draws: line breaks and
 * runs of whitespace fold to single spaces, and the result is cut at the SDK
 * ceiling. Shaping rather than refusing is deliberate — a plugin that asked for
 * a long or multi-line string still gets a usable suggestion instead of an
 * error it cannot repair from inside a turn.
 */
function composerSuggestionText(value: unknown): string {
  if (typeof value !== "string") return "";
  const line = value.replace(/\s+/g, " ").trim();
  return [...line].slice(0, PLUGIN_COMPOSER_SUGGESTION_MAX_CHARS).join("").trim();
}

/** The requested lifetime, clamped into the range the SDK publishes. */
function composerSuggestionTtl(value: unknown): number {
  if (value === undefined || value === null) return PLUGIN_COMPOSER_SUGGESTION_TTL_MS;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw apiError("INVALID_PARAMS", "ttlMs must be a number of milliseconds");
  }
  return Math.min(
    Math.max(Math.round(value), PLUGIN_COMPOSER_SUGGESTION_TTL_MIN_MS),
    PLUGIN_COMPOSER_SUGGESTION_TTL_MAX_MS,
  );
}

/**
 * Bounds for the read-only usage fact listing. The host RPC re-checks the
 * same windows, so a caller that skips this main-process side still cannot
 * widen the scan (spec 07-plugins/03 §usage).
 */
const PLUGIN_USAGE_MAX_WINDOW_MS = 365 * 24 * 60 * 60 * 1000;
const PLUGIN_USAGE_DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Absent/null keeps the host default; anything else must be an integer. */
function pluginUsageProjectId(value: Record<string, unknown>): number | undefined {
  const raw = value.projectId;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw)) {
    throw apiError("INVALID_PARAMS", "projectId must be an integer");
  }
  return raw;
}

/**
 * Mirrors the host-side validation for `usage.listTurns`: absent/null fields
 * stay absent (the host applies the 30-day default window and 200-row page),
 * and anything out of range is rejected here so a plugin sees a plain
 * INVALID_PARAMS instead of a host round-trip. Implied bounds (now / now-30d)
 * are used only to check order and the 365-day cap.
 */
function normalizePluginUsageListTurnsInput(input: unknown): Record<string, unknown> {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input)) {
    throw apiError("INVALID_PARAMS", "usage input must be an object");
  }
  const value = input as Record<string, unknown>;
  const normalized: Record<string, unknown> = {};
  const intField = (key: string): number | undefined => {
    const raw = value[key];
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
      throw apiError("INVALID_PARAMS", `${key} must be a non-negative integer`);
    }
    normalized[key] = raw;
    return raw;
  };
  const fromMs = intField("fromMs");
  const toMs = intField("toMs");
  const resolvedTo = toMs ?? Date.now();
  const resolvedFrom = fromMs ?? resolvedTo - PLUGIN_USAGE_DEFAULT_WINDOW_MS;
  if (resolvedTo < resolvedFrom) {
    throw apiError("INVALID_PARAMS", "toMs must be >= fromMs");
  }
  if (resolvedTo - resolvedFrom > PLUGIN_USAGE_MAX_WINDOW_MS) {
    throw apiError("INVALID_PARAMS", "usage window must span at most 365 days");
  }
  if (value.sessionId !== undefined && value.sessionId !== null) {
    if (typeof value.sessionId !== "string" || !value.sessionId.trim()) {
      throw apiError("INVALID_PARAMS", "sessionId must be a non-empty string");
    }
    normalized.sessionId = value.sessionId;
  }
  const projectId = pluginUsageProjectId(value);
  if (projectId !== undefined) normalized.projectId = projectId;
  if (value.cursor !== undefined && value.cursor !== null) {
    if (typeof value.cursor !== "string") {
      throw apiError("INVALID_PARAMS", "cursor must be a string");
    }
    if (value.cursor) normalized.cursor = value.cursor;
  }
  if (value.limit !== undefined && value.limit !== null) {
    const limit = value.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw apiError("INVALID_PARAMS", "limit must be an integer between 1 and 500");
    }
    normalized.limit = limit;
  }
  return normalized;
}

/** Key for the per-service supervision map. */
function serviceStateKey(pluginId: string, serviceId: string): string {
  return `${pluginId}:${serviceId}`;
}

/** One live bus subscription; the handler itself lives in the plugin process. */
type BusSubscription = {
  id: string;
  pluginId: string;
  pattern: string;
};

/**
 * A runtime subscription is allowed when the manifest declared exactly that
 * pattern, or declared a wider one that covers it — narrowing `a.*` down to
 * `a.b` at runtime is fine, widening is not.
 */
function busSubscribeAllowed(declared: string[] | undefined, pattern: string): boolean {
  if (!declared?.length) return false;
  if (declared.includes(pattern)) return true;
  return isValidBusTopic(pattern) && busTopicAllowed(declared, pattern);
}


/**
 * `realpath` with the input as its own fallback, for a path that may not exist
 * yet. Containment is decided by the host-runtime workspace-files checks; this only exists so the
 * relative path we compare scopes against is expressed in the same terms.
 */
function realpathOrSelf(path: string): string {
  try {
    return realpathSync(resolve(path));
  } catch {
    return resolve(path);
  }
}

/**
 * Resolve a plugin-relative path, or null when it would leave the plugin
 * directory. Manifest validation already rejects `..`, so this is defense in
 * depth against symlinked or oddly-cased contributions.
 */
export function resolveInsidePlugin(pluginPath: string, relative: string): string | null {
  const root = resolve(pluginPath);
  const target = resolve(root, relative);
  const prefix = root.endsWith(sep) ? root : root + sep;
  return target !== root && target.startsWith(prefix) ? target : null;
}

/**
 * Resolve one theme's declared assets to files inside the plugin package.
 *
 * Package-relative assets are canonicalized after the plugin's `onLoad` hook
 * and rechecked by `resolveThemeAsset` before every host-scheme read. Absolute
 * assets retain their existing behavior.
 */
function resolveThemeAssets(
  pluginPath: string,
  declared: readonly string[],
): { files: Map<string, string>; dropped: number } {
  const files = new Map<string, string>();
  if (!declared.length) return { files, dropped: 0 };
  let total = 0;
  let dropped = 0;
  for (const asset of declared) {
    const normalized = normalizeThemeAssetPath(asset);
    if (!normalized || normalized.split("/").some((segment) => segment.toLowerCase() === "node_modules")) {
      dropped += 1;
      continue;
    }
    const absolute = isExternalThemeAssetPath(normalized)
      ? resolveAbsoluteThemeAssetPath(normalized)
      : resolvePackageThemeAssetPath(pluginPath, normalized);
    if (!absolute || !existsSync(absolute)) {
      dropped += 1;
      continue;
    }
    try {
      total += statSync(absolute).size;
    } catch {
      dropped += 1;
      continue;
    }
    files.set(normalized, absolute);
  }
  if (total > THEME_ASSET_MAX_BYTES) return { files: new Map(), dropped: declared.length };
  return { files, dropped };
}

/**
 * Read `contributes.windowAppearance`.
 *
 * Only the two palette slots the host honours survive; the shape is the
 * manifest validator's job, and anything that slips past it is dropped here
 * rather than handed to `setBackgroundColor`.
 */
function resolveWindowBackground(
  value: unknown,
): { light?: string; dark?: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const backgroundColor = (value as { backgroundColor?: unknown }).backgroundColor;
  if (!backgroundColor || typeof backgroundColor !== "object") return undefined;
  const result: { light?: string; dark?: string } = {};
  for (const key of ["light", "dark"] as const) {
    const color = (backgroundColor as Record<string, unknown>)[key];
    if (typeof color === "string" && WINDOW_BACKGROUND_COLOR_PATTERN.test(color)) {
      result[key] = color;
    }
  }
  return result.light || result.dark ? result : undefined;
}

function resolveWindowCornerRadius(value: unknown): number | undefined {
  if (!value || typeof value !== "object") return undefined;
  const radius = (value as { cornerRadius?: unknown }).cornerRadius;
  return typeof radius === "number" && Number.isInteger(radius) &&
    radius >= 0 && radius <= MAX_WINDOW_CORNER_RADIUS
    ? radius
    : undefined;
}

/** Default spawner: an Electron utilityProcess per plugin. */
const spawnUtilityProcess: PluginProcessSpawner = async ({ pluginId, entry, pluginPath }) => {
  const { app, utilityProcess } = await import("electron");
  const env = pluginChildEnv(pluginId, pluginPath, app.isPackaged ? process.resourcesPath : undefined);
  const child = utilityProcess.fork(entry, [], {
    serviceName: `pi-plugin-${pluginId.replace(/[^a-zA-Z0-9._-]/g, "_")}`,
    stdio: "pipe",
    env,
  });
  return {
    postMessage: (message) => child.postMessage(message),
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    onLog: (handler) => {
      child.stdout?.on("data", (chunk: Buffer | string) => handler("info", String(chunk).trimEnd()));
      child.stderr?.on("data", (chunk: Buffer | string) => handler("error", String(chunk).trimEnd()));
    },
    kill: () => {
      child.kill();
    },
  };
};

const SPEECH_HTTP_PARSE = new Set([
  "bytes",
  "json-text",
  "json-path",
  "openai-transcription",
  "openai-chat-audio",
]);

function parseSpeechAdapterReply(value: unknown): {
  kind: "text" | "audio" | "http";
  text?: string;
  mimeType?: string;
  data?: string;
  call?: Record<string, unknown>;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw apiError("INVALID_ARGUMENT", "speech adapter reply is invalid");
  }
  const record = value as Record<string, unknown>;
  if (record.kind === "text") {
    const text = typeof record.text === "string" ? record.text.trim() : "";
    if (!text) throw apiError("PROVIDER_ERROR", "speech adapter returned empty text");
    return { kind: "text", text };
  }
  if (record.kind === "audio") {
    const data = typeof record.data === "string" ? record.data.trim() : "";
    const mimeType =
      typeof record.mimeType === "string" && record.mimeType.trim()
        ? record.mimeType.trim()
        : "application/octet-stream";
    if (!data) throw apiError("PROVIDER_ERROR", "speech adapter returned empty audio");
    return { kind: "audio", mimeType, data };
  }
  if (record.kind === "http") {
    const call = record.call;
    if (!call || typeof call !== "object" || Array.isArray(call)) {
      throw apiError("INVALID_ARGUMENT", "speech adapter http call is invalid");
    }
    const spec = call as Record<string, unknown>;
    if (typeof spec.url !== "string" || !spec.url.trim()) {
      throw apiError("INVALID_ARGUMENT", "speech adapter http call is invalid");
    }
    if (typeof spec.parse !== "string" || !SPEECH_HTTP_PARSE.has(spec.parse)) {
      throw apiError("INVALID_ARGUMENT", "speech adapter http parse is invalid");
    }
    return { kind: "http", call: spec };
  }
  throw apiError("INVALID_ARGUMENT", "speech adapter reply kind is invalid");
}

export class PluginRuntime {
  private commands = new Map<string, RegisteredCommand>();
  private tools = new Map<string, RegisteredPluginTool>();
  private speechAdapters = new Map<string, {
    protocol: string;
    label: string;
    roles: Array<"transcribe" | "synthesize">;
    pluginId: string;
  }>();
  private skills = new Map<string, RegisteredPluginSkill>();
  private agentExtensions = new Map<string, RegisteredAgentExtension>();
  private themes = new Map<string, RegisteredPluginTheme>();
  /**
   * Declared theme assets, keyed by plugin id and then by the package-relative
   * path the sheet writes. The `plugin-asset:` handler answers only from here,
   * so a path nobody declared has no URL at all (ADR 0248).
   */
  private themeAssets = new Map<string, Map<string, string>>();
  private themeAssetGroups = new Map<string, Map<string, ReadonlyMap<string, string>>>();
  private mcpClients = new Map<string, McpServerClient[]>();
  private readonly mcpCalls = new McpCallRegistry();
  private serviceStates = new Map<string, PluginServiceStatus>();
  private busSubscriptions = new Map<string, BusSubscription>();
  private busRate = new Map<string, { windowStart: number; count: number }>();
  private readonly runs = new PluginRuns();
  private readonly toolInvocations = new PluginToolInvocations();
  private readonly rendererCalls = new RendererCallRelay();
  /** Gesture tokens issued for one in-flight plugin UI call, keyed by plugin id. */
  private readonly activeGestureTokens = new Map<string, Set<string>>();
  /** Whether the current child host-API call runs inside a trusted UI gesture. */
  private readonly userGestureContext = new AsyncLocalStorage<boolean>();
  private completeRate = new Map<string, { windowStart: number; count: number }>();
  /**
   * File accesses the user allowed for the rest of the run, keyed
   * `<mode>:<directory>`. In memory only: a session grant that outlived the
   * session would be a standing permission nobody reviewed.
   */
  private fsConsent = new Map<string, Set<string>>();
  /**
   * Desktop operations the user allowed a plugin until quit. In memory only,
   * and dropped when the plugin is explicitly stopped.
   */
  private desktopConsent = new PluginDesktopConsentGrants();
  /** Cached write ledgers, keyed by plugin id. */
  private writeLedgers = new Map<string, Record<string, number>>();
  private nextBusSubscription = 1;
  /** Crash-restart bookkeeping, backoff timers, and bounded retry cap. */
  private crashSupervisor: PluginCrashSupervisor<LoadedPlugin>;
  /** Set once app shutdown begins; in-flight loads and restarts lose ownership. */
  private disposed = false;
  /** Bumped by explicit unload so a supervised reload knows it was cancelled. */
  private loadEpochs = new Map<string, number>();
  private loaded = new Map<string, LoadedPlugin>();
  private toasts: Array<{ message: string; level?: string }> = [];
  private services: PluginHostServices;
  /**
   * Development plugins under watch, with the permission ceiling the user
   * approved when they picked the folder. Survives a failed reload so the fix
   * that follows a syntax error still gets picked up.
   */
  private devPlugins = new Map<
    string,
    { path: string; permissions: string[]; fs: PluginFsPolicy }
  >();
  /** Plugin ids inside `reloadDevPlugin`, whose watch must outlive the unload. */
  private reloading = new Set<string>();
  private watcher: DevPluginWatcher;

  constructor(
    services?: Partial<PluginHostServices>,
    watcherOptions?: Pick<DevPluginWatcherDeps, "watch" | "debounceMs" | "max">,
  ) {
    this.services = {
      getWorkspacePath: () => null,
      showToast: (message, level) => {
        this.toasts.push({ message, level });
      },
      notify: (input) => {
        this.toasts.push({ message: `${input.title}${input.body ? `: ${input.body}` : ""}` });
      },
      getNotificationPermission: () => "unsupported",
      requestNotificationPermission: async () => "unsupported",
      showNativeNotification: async () => ({
        shown: false,
        permission: "unsupported",
      }),
      openExternal: async () => {
        throw apiError("UNSUPPORTED", "openExternal service missing");
      },
      openPath: async () => {
        throw apiError("UNSUPPORTED", "openPath service missing");
      },
      openInBrowser: async () => {
        throw apiError("UNAVAILABLE", "Browser service missing");
      },
      readClipboard: async () => "",
      writeClipboard: async () => undefined,
      readClipboardHistory: async () => [],
      openPanel: async (request) => {
        this.toasts.push({ message: `Opened panel for ${request.pluginId}` });
      },
      closePanel: async () => undefined,
      ...services,
    };
    this.crashSupervisor = new PluginCrashSupervisor<LoadedPlugin>({
      isDisposed: () => this.disposed,
      isLoaded: (pluginId) => this.loaded.has(pluginId),
      loadEpoch: (pluginId) => this.loadEpoch(pluginId),
      reload: (loaded, _attempt, expectedLoadEpoch) =>
        this.loadFromPath(loaded.path, [...loaded.permissions], { expectedLoadEpoch, expectedPluginId: loaded.manifest.id }).then(() => undefined),
      showCrashToast: (loaded) => this.showCrashToast(loaded),
      markServicesFailed: (loaded, attempts, message) => this.markServices(loaded, "failed", attempts, message),
      audit: (entry) => this.services.audit?.(entry),
      onRecovered: async (loaded, attempt) => {
        await this.services.onPluginRecovered?.({ pluginId: loaded.manifest.id, name: loaded.manifest.name, attempt });
      },
    });
    this.watcher = new DevPluginWatcher({
      ...watcherOptions,
      reload: (pluginId) => this.reloadDevPlugin(pluginId),
      onProblem: (pluginId, message) => {
        this.services.audit?.({
          pluginId,
          api: "plugin.watch.error",
          ok: false,
          message,
          ts: Date.now(),
        });
      },
    });
  }

  setServices(services: Partial<PluginHostServices>): void {
    this.services = { ...this.services, ...services };
  }

  getCommands(): RegisteredCommand[] {
    return [...this.commands.values()];
  }

  getTools(): RegisteredPluginTool[] {
    return [...this.tools.values()];
  }

  getSpeechAdapter(protocol: string) {
    return this.speechAdapters.get(protocol);
  }

  listSpeechAdapters() {
    return [...this.speechAdapters.values()].map((entry) => ({
      id: entry.protocol,
      label: entry.label,
      roles: [...entry.roles],
      source: "plugin" as const,
      pluginId: entry.pluginId,
    }));
  }

  async runSpeechAdapter(
    job: { binding: { protocol: string } } & Record<string, unknown>,
    payload: Record<string, unknown>,
  ) {
    const adapter = this.speechAdapters.get(String(job.binding.protocol));
    if (!adapter) {
      throw apiError("SPEECH_PROTOCOL_UNSUPPORTED", `unknown speech protocol: ${job.binding.protocol}`);
    }
    const loaded = this.loaded.get(adapter.pluginId);
    if (!loaded?.child || loaded.disposing) {
      throw apiError("NOT_FOUND", `plugin not loaded: ${adapter.pluginId}`);
    }
    const reply = await this.sendToChild(
      loaded,
      {
        t: "call",
        method: "speech.handle",
        payload: { protocol: adapter.protocol, ...payload, role: (job as { role?: string }).role },
      },
      60_000,
    );
    return parseSpeechAdapterReply(reply);
  }

  /** ExtensionAPI modules from loaded plugins holding `agent.extension`. */
  getAgentExtensions(): RegisteredAgentExtension[] {
    return [...this.agentExtensions.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Catalog of active plugin skills, ordered by id for a stable prompt. */
  getSkills(): RegisteredPluginSkill[] {
    return [...this.skills.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Themes contributed by loaded plugins, ordered by id for a stable list. */
  getThemes(): RegisteredPluginTheme[] {
    return [...this.themes.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Absolute path of one declared theme asset, or null.
   *
   * The `plugin-asset:` handler calls this for every request, so a disabled
   * plugin, an undeclared path, and a path outside the package all answer null
   * for the same reason.
   */
  /**
   * Serve an absolute local file to a theme that referenced it by path.
   *
   * A runtime-registered theme has no manifest entry to declare assets in, so the
   * reference itself is the authorization: an absolute path on the extension
   * whitelist that exists on disk is added to this plugin's asset map for as long
   * as the plugin stays loaded (unloading a plugin clears the whole map).
   *
   * The upsert is a message, not a file write, so a theme can pick up a new image
   * without the plugin reloading.
   */
  private externalThemeAsset(loaded: LoadedPlugin, target: string): string | null {
    const key = normalizeThemeAssetPath(target);
    if (!key || !isExternalThemeAssetPath(key)) return null;
    const absolute = resolveAbsoluteThemeAssetPath(key);
    if (!absolute) return null;
    let stats: Stats;
    try {
      stats = statSync(absolute);
    } catch {
      return null;
    }
    if (!stats.isFile() || stats.size > THEME_ASSET_MAX_BYTES) return null;
    let registry = this.themeAssets.get(loaded.manifest.id);
    if (!registry) {
      registry = new Map();
      this.themeAssets.set(loaded.manifest.id, registry);
    }
    registry.set(key, absolute);
    return themeAssetUrl(loaded.manifest.id, key);
  }

  resolveThemeAsset(pluginId: string, assetPath: string): Uint8Array | null {
    const normalized = normalizeThemeAssetPath(assetPath);
    if (!normalized) return null;
    const registered = this.themeAssets.get(pluginId)?.get(normalized);
    if (!registered) return null;
    const loaded = this.loaded.get(pluginId);
    if (!loaded) return null;
    const current = isExternalThemeAssetPath(normalized)
      ? resolveAbsoluteThemeAssetPath(normalized)
      : resolvePackageThemeAssetPath(loaded.path, normalized);
    if (current !== registered) return null;
    const groups = this.themeAssetGroups.get(pluginId);
    const owners = groups ? [...groups.values()].filter((group) => group.has(normalized)) : [];
    if (owners.some((group) => !themeAssetGroupWithinBudget(loaded.path, group))) return null;
    return readThemeAssetBytes(registered);
  }

  /** Supervision state of every resident service, ordered for a stable list. */
  getServiceStates(): PluginServiceStatus[] {
    return [...this.serviceStates.values()].sort(
      (a, b) =>
        a.pluginId.localeCompare(b.pluginId) || a.serviceId.localeCompare(b.serviceId),
    );
  }

  /**
   * Read one skill document on demand (the model asks for it by id through the
   * `Skill` tool). Front matter is stripped so the model sees instructions
   * only, and the size cap is re-checked because the file may have changed
   * since load.
   */
  loadSkillBody(id: string): LoadedSkillDocument {
    const skill = this.skills.get(id);
    if (!skill) throw apiError("NOT_FOUND", `unknown skill: ${id}`);
    if (!this.loaded.has(skill.pluginId)) {
      throw apiError("NOT_FOUND", `plugin not loaded: ${skill.pluginId}`);
    }
    let raw: string;
    try {
      raw = readFileSync(skill.path, "utf8");
    } catch {
      throw apiError("NOT_FOUND", `skill document missing: ${id}`);
    }
    if (Buffer.byteLength(raw, "utf8") > MAX_SKILL_BYTES) {
      throw apiError("INVALID_ARGUMENT", `skill document too large: ${id}`);
    }
    const parsed = parseSkillFrontmatter(raw);
    if (!parsed.body) {
      throw apiError("INVALID_ARGUMENT", `skill document is empty: ${id}`);
    }
    this.services.audit?.({
      pluginId: skill.pluginId,
      api: "plugin.skill.load",
      ok: true,
      skillId: skill.id,
      ts: Date.now(),
    });
    return { id: skill.id, name: skill.name, body: parsed.body, location: skill.path };
  }

  /**
   * Source resolver behind the `plugin-renderer://` scheme: the current load
   * of a permission-granted plugin serves module files from inside its own
   * package, and nothing else (`docs/plugin-plan/ui/`).
   */
  resolveRendererSource(pluginId: string, generation: number, requestPath: string): string | null {
    return resolveRendererSourcePath(this.loaded.get(pluginId), generation, requestPath);
  }

  /** What the renderer host loads for this plugin, while it may load anything. */
  rendererDescriptor(pluginId: string): PluginRendererDescriptor | undefined {
    return rendererDescriptorFor(this.loaded.get(pluginId));
  }

  /**
   * The `plugin.call` relay: a renderer slot component asks its own plugin
   * for one JSON answer (`docs/plugin-plan/render/plugin-call/`).
   */
  async callRenderer(
    pluginId: string,
    method: string,
    args: unknown,
    userGesture = false,
  ): Promise<unknown> {
    const loaded = this.loaded.get(pluginId);
    const gestureToken = this.beginUserGesture(pluginId, userGesture === true);
    try {
      return await this.rendererCalls.call(
        pluginId,
        loaded?.child ? loaded : undefined,
        method,
        args,
        (plugin, payload, timeoutMs) =>
          this.sendToChild(
            plugin,
            {
              t: "call",
              method: "renderer.call",
              payload,
              ...(gestureToken ? { userGestureToken: gestureToken } : {}),
            },
            timeoutMs,
          ),
      );
    } finally {
      this.endUserGesture(pluginId, gestureToken);
    }
  }

  /** User-facing transform actions from loaded plugins with explicit consent. */
  getComposerTransforms(pluginId?: string): PluginComposerTransformMeta[] {
    const locale = this.services.getLocale?.();
    const result: PluginComposerTransformMeta[] = [];
    const candidates = pluginId
      ? [this.loaded.get(pluginId)].filter((plugin): plugin is LoadedPlugin => Boolean(plugin))
      : [...this.loaded.values()];
    for (const loaded of candidates) {
      if (loaded.disposing || !loaded.permissions.has("composer.transform")) continue;
      const transforms = loaded.manifest.contributes?.composerTransforms ?? [];
      for (const transform of transforms) {
        result.push({
          pluginId: loaded.manifest.id,
          pluginName: loaded.manifest.name,
          id: transform.id,
          title: resolvePluginLocalizedString(transform.title, locale, transform.id),
          undoTitle: resolvePluginLocalizedString(
            transform.undoTitle,
            locale,
            `Undo ${resolvePluginLocalizedString(transform.title, locale, transform.id)}`,
          ),
        });
      }
    }
    return result;
  }

  /** Invoke only a declared action; the plugin receives the draft text alone. */
  async runComposerTransform(
    input: PluginComposerTransformInput & { pluginId: string },
  ): Promise<string> {
    const pluginId = typeof input?.pluginId === "string" ? input.pluginId.trim() : "";
    const transformId = typeof input?.id === "string" ? input.id.trim() : "";
    const text = typeof input?.text === "string" ? input.text : "";
    const modelKey = typeof input?.modelKey === "string" ? input.modelKey.trim() : undefined;
    if (
      !pluginId ||
      !transformId ||
      !text.trim() ||
      text.length > MAX_COMPOSER_TRANSFORM_TEXT_LENGTH
    ) {
      throw apiError("INVALID_ARGUMENT", "composer transform input is invalid");
    }
    if (modelKey && modelKey.length > 512) {
      throw apiError("INVALID_ARGUMENT", "composer transform modelKey is invalid");
    }
    const loaded = this.loaded.get(pluginId);
    if (!loaded || loaded.disposing || !loaded.child) {
      throw apiError("NOT_FOUND", "composer transform plugin is not loaded");
    }
    this.assertPermission(loaded, "composer.transform");
    const transform = (loaded.manifest.contributes?.composerTransforms ?? []).find(
      (entry) => entry.id === transformId,
    );
    if (!transform) throw apiError("NOT_FOUND", "composer transform is not declared");

    const startedAt = Date.now();
    try {
      const result = await this.sendToChild(
        loaded,
        {
          t: "call",
          method: "composer.transform",
          payload: { id: transformId, text, ...(modelKey ? { modelKey } : {}) },
        },
        PLUGIN_COMPOSER_TRANSFORM_TIMEOUT_MS,
      );
      if (this.loaded.get(pluginId) !== loaded || loaded.disposing) {
        throw apiError("PLUGIN_UNLOADED", "composer transform plugin was unloaded");
      }
      if (typeof result !== "string" || result.length > MAX_COMPOSER_TRANSFORM_TEXT_LENGTH) {
        throw apiError("PLUGIN_INVALID_RESULT", "composer transform must return a text string");
      }
      this.services.audit?.({
        pluginId,
        api: "composer.transform",
        ok: true,
        transformId,
        durationMs: Date.now() - startedAt,
        ts: Date.now(),
      });
      return result;
    } catch (error) {
      this.services.audit?.({
        pluginId,
        api: "composer.transform",
        ok: false,
        transformId,
        errorCode: (error as PluginApiError)?.code ?? "PLUGIN_TRANSFORM_FAILED",
        durationMs: Date.now() - startedAt,
        ts: Date.now(),
      });
      throw error;
    }
  }

  private invalidateSessionContext(loaded: LoadedPlugin) {
    loaded.sessionContextGeneration = (loaded.sessionContextGeneration ?? 0) + 1;
    this.services.onPluginSettingsChanged?.(loaded.manifest.id);
  }

  modelContextProviders(inScope: (pluginId: string) => boolean, kind: "modelContext" | "sessionContext" = "modelContext") {
    return contextProviders(this.loaded, inScope, kind, (loaded, message, signal) =>
      this.sendToChild(loaded, message, 250, signal), this.services.audit);
  }

  callExpertMethod(
    pluginId: string,
    method: "expert.activate" | "expert.deactivate" | "expert.executeTool" | "expert.beforeTurnFinish",
    payload: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const plugin = this.loaded.get(pluginId);
    if (!plugin || !plugin.ready || plugin.disposing || !plugin.child) {
      throw apiError("EXPERT_UNAVAILABLE", `Expert plugin is not loaded: ${pluginId}`);
    }
    return this.sendToChild(plugin, { t: "call", method, payload }, timeoutMs, signal, {
      // A beforeTurnFinish check may need a brief moment after the abort
      // signal to persist its cleanup state (ctx.state.set) before the
      // invocation's state token is revoked.
      settleOnAbort: method === "expert.beforeTurnFinish",
    });
  }

  /** Fixed process hooks only; never consult the command or panel bridges. */
  callContextCard(plugin: LoadedPlugin, input: PluginContextCardInput | PluginContextCardActionInput, signal?: AbortSignal) {
    if (!plugin.ready || plugin.disposing || this.loaded.get(plugin.manifest.id) !== plugin || !plugin.permissions.has("ui.contextCards")) {
      throw apiError("PERMISSION_DENIED", "Context card plugin is unavailable");
    }
    const action = "action" in input;
    return this.sendToChild(plugin, { t: "call", method: action ? "contextCards.action" : "contextCards.items", payload: input },
      action ? 3000 : 1200, signal);
  }

  getLoaded(pluginId: string): LoadedPlugin | undefined {
    return this.loaded.get(pluginId);
  }

  /** OAuth provider entries exposed to the Host's provider sign-in surface. */
  listOAuthProviders(): PluginOAuthProvider[] {
    const result: PluginOAuthProvider[] = [];
    for (const loaded of this.loaded.values()) {
      if (!loaded.permissions.has("provider.oauth")) continue;
      const providers = (loaded.manifest.contributes?.providers ?? []) as PluginProviderContrib[];
      for (const provider of providers) {
        if (provider.authKind !== "oauth") continue;
        result.push({
          pluginId: loaded.manifest.id,
          runtimeId: loaded.runtimeId,
          contributionId: provider.id,
          providerId: `plugin:${loaded.manifest.id}:${provider.id}`,
          name: provider.name,
          loginLabel: provider.oauth?.loginLabel,
          isSubscription: provider.oauth?.isSubscription === true,
        });
      }
    }
    return result;
  }

  /** Invoke a declared provider's OAuth hook after rechecking its grant and owner. */
  async invokeProviderOAuth(
    pluginId: string,
    contributionId: string,
    request: PluginProviderOAuthRequest,
    signal?: AbortSignal,
    expectedRuntimeId?: string,
  ): Promise<unknown> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded || loaded.disposing) {
      throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
    }
    if (expectedRuntimeId && loaded.runtimeId !== expectedRuntimeId) {
      throw apiError("PLUGIN_UNLOADED", "provider OAuth plugin runtime changed");
    }
    this.assertPermission(loaded, "provider.oauth");
    const providers = (loaded.manifest.contributes?.providers ?? []) as PluginProviderContrib[];
    const provider = providers.find((entry) => entry.id === contributionId);
    if (!provider || provider.authKind !== "oauth") {
      throw apiError("PERMISSION_DENIED", "provider OAuth contribution is not declared");
    }
    if (request.providerId !== contributionId) {
      throw apiError("INVALID_ARGUMENT", "provider OAuth contribution does not match");
    }
    try {
      const value = await this.sendToChild(
        loaded,
        { t: "call", method: "provider.oauth", payload: request },
        PLUGIN_PROVIDER_OAUTH_TIMEOUT_MS,
        signal,
      );
      if (this.loaded.get(pluginId) !== loaded || loaded.disposing) {
        throw apiError("PLUGIN_UNLOADED", "provider OAuth plugin runtime changed");
      }
      let bytes = 0;
      try {
        bytes = Buffer.byteLength(JSON.stringify(value ?? null), "utf8");
      } catch {
        throw apiError("INVALID_ARGUMENT", "provider OAuth result must be JSON serializable");
      }
      if (bytes > 64 * 1024) {
        throw apiError("LIMIT_EXCEEDED", "provider OAuth result exceeds 64 KiB");
      }
      this.services.audit?.({
        pluginId,
        api: "provider.oauth",
        operation: request.operation,
        providerId: contributionId,
        ok: true,
        ts: Date.now(),
      });
      return value;
    } catch (error) {
      this.services.audit?.({
        pluginId,
        api: "provider.oauth",
        operation: request.operation,
        providerId: contributionId,
        ok: false,
        errorCode: (error as { code?: string } | null | undefined)?.code ?? "PLUGIN_OAUTH_FAILED",
        ts: Date.now(),
      });
      throw error;
    }
  }

  /**
   * Read a persisted declared variable without exposing the plugin's private
   * settings record. Host-rendered scenic destinations use this only after
   * validating the matching declaration themselves.
   */
  getThemeVariableValue(pluginId: string, themeId: string, name: string): unknown {
    const loaded = this.loaded.get(pluginId);
    if (!loaded) return undefined;
    return this.readThemeVariableValues(loaded, themeId)[name];
  }

  async setScenicThemeBlur(pluginId: string, themeId: string, blur: number): Promise<void> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded || !loaded.permissions.has("ui.theme")) {
      throw apiError("PERMISSION_DENIED", "ui.theme");
    }
    await this.hostApi(loaded).themes.setVariables(themeId, { "--nexus-backdrop-blur": blur });
  }

  /** Manifest settings as the installed-plugin sheet reads them. Titles stay the author's language; plugin-owned UI localizes via `app.getLocale` / `appearance:changed` (ADR 0280). */
  async getPluginSettings(pluginId: string): Promise<PluginSettingDefinition[]> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded) throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
    const values = await this.hostApi(loaded).plugin.getSettings();
    return this.settingsView(loaded, values);
  }

  /** Validate and persist user settings, then notify the plugin process. */
  async setPluginSettings(
    pluginId: string,
    partial: Record<string, unknown>,
  ): Promise<PluginSettingDefinition[]> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded) throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
    if (!partial || typeof partial !== "object" || Array.isArray(partial)) {
      throw apiError("INVALID_ARGUMENT", "plugin settings must be an object");
    }
    const definitions = loaded.manifest.contributes?.settings ?? [];
    const definitionByKey = new Map(definitions.map((setting) => [setting.key, setting]));
    for (const [key, value] of Object.entries(partial)) {
      const definition = definitionByKey.get(key);
      if (!definition) throw apiError("INVALID_ARGUMENT", `unknown plugin setting: ${key}`);
      this.validateSettingValue(definition, value);
    }
    const current = await this.hostApi(loaded).plugin.getSettings();
    const next = { ...current, ...partial };
    await this.hostApi(loaded).plugin.setSettings(partial);
    loaded.child?.postMessage({
      t: "event",
      event: "plugin:settingsChanged",
      args: [next],
    });
    return this.settingsView(loaded, next);
  }

  private settingsView(
    loaded: LoadedPlugin,
    values: Record<string, unknown>,
  ): PluginSettingDefinition[] {
    return (loaded.manifest.contributes?.settings ?? []).map((setting) => ({
      key: setting.key,
      title: setting.title,
      ...(setting.description ? { description: setting.description } : {}),
      type: setting.type as PluginSettingDefinition["type"],
      ...(setting.default === undefined ? {} : { default: setting.default }),
      ...(setting.enum ? { enum: setting.enum } : {}),
      ...(setting.command ? { command: setting.command } : {}),
      scope: "plugin",
      value: values[setting.key] ?? setting.default,
    }));
  }

  private validateSettingValue(
    setting: PluginSettingContrib,
    value: unknown,
  ): void {
    switch (setting.type) {
      case "string":
        if (typeof value !== "string") throw apiError("INVALID_ARGUMENT", `setting ${setting.key} must be a string`);
        return;
      case "number":
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw apiError("INVALID_ARGUMENT", `setting ${setting.key} must be a finite number`);
        }
        return;
      case "boolean":
        if (typeof value !== "boolean") throw apiError("INVALID_ARGUMENT", `setting ${setting.key} must be a boolean`);
        return;
      case "json":
        try {
          if (JSON.stringify(value) === undefined) {
            throw new Error("not JSON serializable");
          }
        } catch {
          throw apiError("INVALID_ARGUMENT", `setting ${setting.key} must be JSON serializable`);
        }
        return;
      case "select":
        if (!setting.enum?.some((option) => Object.is(option.value, value))) {
          throw apiError("INVALID_ARGUMENT", `setting ${setting.key} has an invalid option`);
        }
        return;
      case "shortcut": {
        if (typeof value !== "string") {
          throw apiError("INVALID_ARGUMENT", `setting ${setting.key} must be a shortcut`);
        }
        const normalized = normalizeKeybinding(value);
        const platform = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "win32" : "linux";
        if (!normalized || !isAllowedKeybinding(normalized) || isReservedKeybinding(normalized, platform)) {
          throw apiError("INVALID_ARGUMENT", `setting ${setting.key} has an invalid shortcut`);
        }
        return;
      }
      default:
        throw apiError("INVALID_ARGUMENT", `setting ${setting.key} has an unsupported type`);
    }
  }

  listLoaded(): LoadedPlugin[] {
    return [...this.loaded.values()];
  }

  drainToasts(): string[] {
    const t = this.toasts.map((x) => x.message);
    this.toasts = [];
    return t;
  }

  canReadArtifacts(pluginId: string): boolean {
    const loaded = this.loaded.get(pluginId);
    return !!loaded && !loaded.disposing && loaded.permissions.has("session.artifacts.read");
  }

  broadcastEvent(event: string, args: unknown[] = [], filter?: (pluginId: string) => boolean): void {
    for (const loaded of this.loaded.values()) {
      if (filter && !filter(loaded.manifest.id)) continue;
      if ((event === "session:turnStarted" || event === "session:userMessagePersisted") &&
          (!filter || loaded.disposing || !loaded.permissions.has("session.observe"))) continue;
      try {
        loaded.child?.postMessage({ t: "event", event, args });
      } catch (error) {
        // One unreachable recipient must not starve the rest of the fan-out. The
        // event is one-way: whoever is live still receives it.
        this.services.audit?.({
          pluginId: loaded.manifest.id,
          api: "plugin.event.error",
          ok: false,
          event,
          message: (error as Error).message,
          ts: Date.now(),
        });
      }
    }
  }

  /**
   * Validate the manifest, start a dedicated host process and run `onLoad`
   * inside it. Contribution points arrive over RPC while `onLoad` runs; a
   * failure anywhere rolls the whole load back (spec 05 §7).
   */
  async loadFromPath(
    pluginPath: string,
    grantedPermissions?: string[],
    options: { development?: boolean; expectedLoadEpoch?: number; expectedPluginId?: string } = {},
  ): Promise<PluginManifest> {
    if (this.disposed) {
      throw apiError(
        "PLUGIN_UNLOADED",
        "Plugin load cancelled: application is shutting down",
      );
    }
    const manifestPath = join(pluginPath, "manifest.json");
    if (!existsSync(manifestPath)) {
      throw new Error("PLUGIN_INVALID: manifest.json missing");
    }
    // Generated no-op `main.js` wrappers fail under package `"type":"module"`.
    repairImportedExtensionWrapper(pluginPath);
    const raw = JSON.parse(readFileSync(manifestPath, "utf8"));
    const validated = validateManifest(raw);
    if (!validated.ok || !validated.manifest) {
      throw new Error(`PLUGIN_INVALID: ${validated.error}`);
    }
    const manifest = validated.manifest;
    if (options.expectedPluginId !== undefined && manifest.id !== options.expectedPluginId) {
      throw apiError(
        "PERMISSION_DENIED",
        `manifest identity changed from ${options.expectedPluginId} to ${manifest.id}; reload it from the Plugins page to review`,
      );
    }
    const startEpoch = this.loadEpoch(manifest.id);
    const expectedLoadEpoch = options.expectedLoadEpoch;
    const preserveSupervision = expectedLoadEpoch !== undefined;
    let activeEpoch = expectedLoadEpoch;
    let published: LoadedPlugin | undefined;
    const loadCancelled = () =>
      this.disposed ||
      (activeEpoch !== undefined && this.loadEpoch(manifest.id) !== activeEpoch) ||
      (published !== undefined &&
        (published.disposing || this.loaded.get(manifest.id) !== published));
    const assertLoadActive = () => {
      if (this.disposed) {
        throw apiError(
          "PLUGIN_UNLOADED",
          "Plugin load cancelled: application is shutting down",
        );
      }
      if (loadCancelled()) {
        throw apiError("PLUGIN_UNLOADED", "Plugin load cancelled: plugin was unloaded");
      }
    };
    const access = resolveFsAccess(manifest);
    const declared = new Set(access.permissions);
    // Only supervised recovery is implicit; explicit approvals and reloads
    // check their own ceiling before calling loadFromPath.
    if (preserveSupervision) {
      this.assertDevApprovalWithinCeiling(manifest.id, access.permissions, access.policy);
    }
    await this.unload(manifest.id, {
      preserveSupervision,
      preserveDevState: this.devPlugins.has(manifest.id),
    });
    if (activeEpoch === undefined) activeEpoch = startEpoch + 1;
    assertLoadActive();

    const mainPath = resolveInsidePlugin(pluginPath, manifest.main);
    if (!mainPath) {
      throw new Error("PLUGIN_INVALID: main entry must stay inside the plugin directory");
    }
    if (!existsSync(mainPath)) {
      throw new Error("PLUGIN_LOAD_FAILED: main entry missing");
    }

    // A grant list is the user's answer and it is final: re-adding everything
    // the manifest declares would quietly undo `plugins.revokePermissions` on
    // the next load. Only a load with no recorded answer falls back to the
    // declaration.
    const granted =
      grantedPermissions === undefined
        ? declared
        : new Set(
            resolveFsAccess({ permissions: grantedPermissions }).permissions.filter(
              (perm) => declared.has(perm),
            ),
          );

    if (
      manifest.id === PROMPT_ENHANCEMENT_PLUGIN_ID &&
      granted.has("composer.transform") &&
      (manifest.contributes?.composerTransforms?.length ?? 0) > 0 &&
      this.services.getLegacyPromptEnhancementSettings
    ) {
      let legacy: LegacyPromptEnhancementSettings | null | undefined;
      let loadedLegacy = false;
      try {
        legacy = await this.services.getLegacyPromptEnhancementSettings();
        loadedLegacy = true;
      } catch (error) {
        this.services.audit?.({
          pluginId: manifest.id,
          api: "plugin.settings.migrate",
          ok: false,
          errorCode: (error as PluginApiError)?.code ?? "MIGRATION_FAILED",
          ts: Date.now(),
        });
      }
      assertLoadActive();
      if (loadedLegacy) {
        try {
          const migration = migrateLegacyPromptEnhancementSettings(
            this.pluginDataDir(manifest.id),
            legacy,
          );
          if (migration.migrated.length > 0) {
            this.services.audit?.({
              pluginId: manifest.id,
              api: "plugin.settings.migrate",
              ok: true,
              keys: migration.migrated,
              ts: Date.now(),
            });
          }
        } catch (error) {
          this.services.audit?.({
            pluginId: manifest.id,
            api: "plugin.settings.migrate",
            ok: false,
            errorCode: (error as PluginApiError)?.code ?? "MIGRATION_FAILED",
            ts: Date.now(),
          });
        }
      }
    }
    assertLoadActive();

    const entry =
      this.services.hostEntry ??
      join(getModuleDirectory(import.meta.url), "plugin-host-process.js");
    const spawn = this.services.spawnProcess ?? spawnUtilityProcess;
    const child = await spawn({ pluginId: manifest.id, entry, pluginPath });
    if (loadCancelled()) {
      try {
        child.kill();
      } catch {
        // A child that finished spawning after cancellation must not survive.
      }
      throw apiError(
        "PLUGIN_UNLOADED",
        "Plugin load cancelled before the host was published",
      );
    }

    const loaded: LoadedPlugin = {
      manifest,
      runtimeId: randomUUID(),
      path: pluginPath,
      development: options.development ?? this.devPlugins.has(manifest.id),
      permissions: granted,
      fsPolicy: access.policy,
      legacyFs: access.legacy,
      deletes: [],
      dropGrants: new Map(),
      child,
      mcpClients: [],
      pending: new Map(),
      nextCallId: 1,
      disposing: false,
      ready: false,
    };
    published = loaded;
    this.loaded.set(manifest.id, loaded);
    const abandonLoad = (instance: LoadedPlugin) =>
      this.unload(manifest.id, {
        preserveSupervision,
        preserveDevState: this.devPlugins.has(manifest.id),
        instance,
      });

    child.onMessage((message) => this.handleChildMessage(loaded, message));
    child.onExit((code) => this.handleChildExit(loaded, code));
    child.onLog?.((level, message) => {
      if (!message) return;
      this.services.audit?.({
        pluginId: manifest.id,
        api: "plugin.stdio",
        level,
        message,
        ts: Date.now(),
      });
    });

    try {
      await this.sendToChild(
        loaded,
        {
          t: "init",
          pluginId: manifest.id,
          pluginPath,
          main: manifest.main,
          manifest,
        },
        PLUGIN_LOAD_TIMEOUT_MS,
      );
      assertLoadActive();
    } catch (error) {
      const cancelled =
        this.disposed ||
        (activeEpoch !== undefined && this.loadEpoch(manifest.id) !== activeEpoch) ||
        (published?.disposing ?? false);
      await abandonLoad(loaded);
      if (!cancelled) {
        this.services.audit?.({
          pluginId: manifest.id,
          api: "plugin.load.error",
          ok: false,
          errorCode: (error as PluginApiError).code ?? "PLUGIN_LOAD_FAILED",
          ts: Date.now(),
        });
      }
      throw error;
    }

    this.registerSkills(loaded);
    this.registerAgentExtensions(loaded);
    this.registerThemes(loaded);
    await this.registerMcpServers(loaded, loadCancelled);
    if (loadCancelled()) {
      await abandonLoad(loaded);
      throw apiError("PLUGIN_UNLOADED", "Plugin load cancelled during registration");
    }
    await this.startServices(loaded);
    if (loadCancelled()) {
      await abandonLoad(loaded);
      throw apiError("PLUGIN_UNLOADED", "Plugin load cancelled during startup");
    }
    // Shortcut commands must already have been registered by the child's onLoad.
    this.registerDeclaredShortcuts(loaded);
    loaded.ready = true;
    this.services.audit?.({
      pluginId: manifest.id,
      api: "plugin.load.success",
      ok: true,
      ts: Date.now(),
    });
    return manifest;
  }

  /** Abort this session's invocations without affecting sibling sessions. */
  cancelSessionTools(sessionId: string, reason = "Session tool execution aborted"): void {
    this.toolInvocations.cancelSession(sessionId, reason);
    this.mcpCalls.cancelSession(sessionId);
  }

  /** Deregister contributions, run `onUnload` in the child, then stop it. */
  async unload(
    pluginId: string,
    options: { preserveSupervision?: boolean; preserveDevState?: boolean; instance?: LoadedPlugin } = {},
  ): Promise<void> {
    const instance = options.instance;
    const explicit = instance === undefined;
    const loaded = instance ?? this.loaded.get(pluginId);
    const ownsSlot = loaded !== undefined && this.loaded.get(pluginId) === loaded;
    if (!options.preserveSupervision && (explicit || ownsSlot)) {
      // Explicit unload wins over supervision, including an in-flight reload.
      this.loadEpochs.set(pluginId, this.loadEpoch(pluginId) + 1);
      this.crashSupervisor.cancel(pluginId);
      this.desktopConsent.revoke(pluginId);
    }
    if (loaded) {
      loaded.disposing = true;
      this.runs.cancel(loaded);
      this.toolInvocations.cancelOwner(loaded, "Plugin unloaded");
      if (ownsSlot) await this.stopServices(loaded);
    }
    if (loaded?.child) {
      loaded.disposing = true;
      try {
        await this.sendToChild(
          loaded,
          { t: "call", method: "lifecycle.unload", payload: {} },
          PLUGIN_HOOK_TIMEOUT_MS,
        );
      } catch {
        // A stuck or already-dead child must never block teardown.
      }
      this.rejectPending(loaded, apiError("PLUGIN_UNLOADED", `plugin unloaded: ${pluginId}`));
      try {
        loaded.child.kill();
      } catch {
        // Already gone.
      }
    }
    if (loaded && this.loaded.get(pluginId) !== loaded) {
      // A stale load may only tear down its own host and MCP clients; the
      // slot now belongs to a newer generation (or was already cleaned).
      for (const client of loaded.mcpClients) {
        try {
          client.close();
        } catch {
          // Teardown is best effort.
        }
      }
      return;
    }
    this.clearContributions(pluginId);
    this.loaded.delete(pluginId);
    // A reload unloads before it loads; its watch has to outlive that, and so
    // does the permission ceiling it reloads against.
    if (!this.reloading.has(pluginId) && !options.preserveDevState) {
      this.watcher.remove(pluginId);
      this.devPlugins.delete(pluginId);
    }
    await this.services.closePanel(pluginId);
    this.services.onPluginUnload?.(pluginId);
    if (loaded) {
      this.services.audit?.({ pluginId, api: "plugin.unload", ok: true, ts: Date.now() });
    }
  }

  /**
   * Watch a loaded development plugin so source edits reload it in place.
   *
   * The permission set recorded here is the ceiling for every later reload:
   * grants were approved against the manifest as it looked when the user chose
   * the folder, and no file edit may widen them.
   */
  watchDevPlugin(pluginId: string): void {
    const loaded = this.loaded.get(pluginId);
    if (!loaded) return;
    this.devPlugins.set(pluginId, {
      path: loaded.path,
      permissions: [...loaded.permissions],
      fs: loaded.fsPolicy,
    });
    this.watcher.add(pluginId, loaded.path);
  }

  isWatchingDevPlugin(pluginId: string): boolean {
    return this.watcher.isWatching(pluginId);
  }

  /**
   * The approval a development plugin is loaded under: the permission set and
   * the file scope the user accepted when they last reviewed it, or null when
   * the plugin is not watched. Both the hot reload and the manual reload measure
   * a manifest edit against this record, never against the manifest itself —
   * the manifest is the request, this is the answer.
   */
  devApproval(pluginId: string): { permissions: string[]; fs: PluginFsPolicy } | null {
    const dev = this.devPlugins.get(pluginId);
    return dev ? { permissions: [...dev.permissions], fs: dev.fs } : null;
  }

  /** Stop every watch; called on app quit alongside the other subsystems. */
  disposeWatchers(): void {
    this.watcher.disposeAll();
    this.devPlugins.clear();
  }

  /**
   * Tear every plugin host down for app quit.
   *
   * Quitting kills the children either way; what this adds is that they go down
   * *as a shutdown*. `disposing` is set before anything else so the exits that
   * follow are not read as crashes — otherwise every quit ends in an error log,
   * an "unexpectedly stopped" toast, and a supervisor scheduling restarts into a
   * closing app.
   *
   * Plugins stop in parallel and the whole sequence is bounded: a wedged
   * `onUnload` must never be the reason the app appears to hang on quit.
   */
  async disposeAll(): Promise<void> {
    this.disposed = true;
    this.mcpCalls.cancelAll();
    // A crashed plugin waiting out its backoff has no `loaded` entry; cancel
    // every supervisor timer, not only the ones still attached to a host.
    this.crashSupervisor.cancelAll();
    const loadedPlugins = [...this.loaded.values()];
    // Mark first, in one pass: a child that dies while a sibling is still
    // stopping must already be covered by the guard in `handleChildExit`.
    for (const loaded of loadedPlugins) {
      loaded.disposing = true;
      this.runs.cancel(loaded);
      this.toolInvocations.cancelOwner(loaded, "Application shutting down");
    }
    this.disposeWatchers();
    await Promise.race([
      Promise.allSettled(loadedPlugins.map((loaded) => this.disposePlugin(loaded))),
      new Promise((resolve) => setTimeout(resolve, PLUGIN_DISPOSE_ALL_TIMEOUT_MS).unref?.()),
    ]);
    // Whatever survived the budget is killed outright; the app is going away.
    for (const loaded of loadedPlugins) {
      try {
        loaded.child?.kill();
      } catch {
        // Already gone.
      }
    }
    this.loaded.clear();
    this.serviceStates.clear();
  }

  /** Stop one plugin's services and run its unload hook, for `disposeAll`. */
  private async disposePlugin(loaded: LoadedPlugin): Promise<void> {
    const pluginId = loaded.manifest.id;
    await this.stopServices(loaded);
    if (!loaded.child) return;
    try {
      await this.sendToChild(
        loaded,
        { t: "call", method: "lifecycle.unload", payload: {} },
        PLUGIN_SHUTDOWN_HOOK_TIMEOUT_MS,
      );
    } catch {
      // A stuck or already-dead child must never block quit.
    }
    this.rejectPending(loaded, apiError("PLUGIN_UNLOADED", `plugin unloaded: ${pluginId}`));
    this.clearContributions(pluginId);
  }

  /** Refuse a development manifest that requests beyond its approved ceiling. */
  private assertDevApprovalWithinCeiling(pluginId: string, declared: string[], fs: PluginFsPolicy): void {
    const dev = this.devPlugins.get(pluginId);
    if (!dev) return;
    const ceiling = new Set(dev.permissions);
    const added = declared.filter((permission) => !ceiling.has(permission));
    const widened = widenedFsScope(dev.fs, fs);
    if (added.length || widened.length) {
      throw new Error(`PERMISSION_DENIED: manifest now requests ${[...added, ...widened].join(", ")}; reload it from the Plugins page to review`);
    }
  }

  /**
   * Re-run a watched development plugin from disk.
   *
   * A manifest that now declares permissions outside the recorded ceiling stops
   * here: hot reload must never widen a permission set behind the gateway. The
   * plugin stays watched either way, so the edit that fixes a broken reload is
   * picked up like any other.
   */
  async reloadDevPlugin(pluginId: string): Promise<void> {
    const dev = this.devPlugins.get(pluginId);
    if (!dev) return;
    const name = this.loaded.get(pluginId)?.manifest.name ?? pluginId;
    this.reloading.add(pluginId);
    try {
      const declaredAccess = readDeclaredAccess(dev.path);
      const declared = declaredAccess.permissions;
      this.assertDevApprovalWithinCeiling(pluginId, declared, declaredAccess.fs);
      // Grants follow the manifest downwards, never upwards: a permission the
      // author removed stops being available on the next reload.
      const manifest = await this.loadFromPath(dev.path, declared, { development: true });
      this.devPlugins.set(pluginId, {
        path: dev.path,
        permissions: dev.permissions,
        fs: dev.fs,
      });
      this.services.audit?.({
        pluginId,
        api: "plugin.reload.success",
        ok: true,
        ts: Date.now(),
      });
      await this.services.onPluginReloaded?.({ pluginId, name: manifest.name, ok: true });
    } catch (error) {
      const message = (error as Error).message;
      this.services.audit?.({
        pluginId,
        api: "plugin.reload.error",
        ok: false,
        message,
        ts: Date.now(),
      });
      await this.services.onPluginReloaded?.({ pluginId, name, ok: false, message });
    } finally {
      this.reloading.delete(pluginId);
    }
  }

  async invokePanelBridge(
    pluginId: string,
    channel: string,
    payload?: Record<string, unknown>,
    context?: PluginPanelBridgeContext,
  ): Promise<unknown> {
    const userGesture = context?.userGesture === true;
    const gestureToken = this.beginUserGesture(pluginId, userGesture);
    try {
      return await this.userGestureContext.run(userGesture, () =>
        this.toolInvocations.withoutContext(() =>
          this.invokePanelWithoutToolContext(pluginId, channel, payload, context, gestureToken),
        ),
      );
    } finally {
      this.endUserGesture(pluginId, gestureToken);
    }
  }

  private beginUserGesture(pluginId: string, userGesture: boolean): string | undefined {
    if (!userGesture) return undefined;
    const token = randomUUID();
    let tokens = this.activeGestureTokens.get(pluginId);
    if (!tokens) {
      tokens = new Set();
      this.activeGestureTokens.set(pluginId, tokens);
    }
    tokens.add(token);
    return token;
  }

  private endUserGesture(pluginId: string, token: string | undefined): void {
    if (!token) return;
    const tokens = this.activeGestureTokens.get(pluginId);
    if (!tokens) return;
    tokens.delete(token);
    if (tokens.size === 0) this.activeGestureTokens.delete(pluginId);
  }

  private acceptUserGestureToken(pluginId: string, invocationId: unknown, token: unknown): boolean {
    if (invocationId !== undefined) return false;
    if (typeof token !== "string" || !token) return false;
    return this.activeGestureTokens.get(pluginId)?.has(token) === true;
  }

  private async invokePanelWithoutToolContext(
    pluginId: string,
    channel: string,
    payload?: Record<string, unknown>,
    context?: PluginPanelBridgeContext,
    gestureToken?: string,
  ): Promise<unknown> {
    const loaded = this.loaded.get(pluginId);
    if (!loaded) throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
    const forwardToPanel = () => this.sendToChild(loaded,
      {
        t: "call",
        method: "panel.invoke",
        payload: { channel, payload: payload ?? {} },
        ...(gestureToken ? { userGestureToken: gestureToken } : {}),
      }, PLUGIN_PANEL_TIMEOUT_MS);
    if (PANEL_SKILL_CHANNELS.has(channel)) return forwardToPanel();
    if (artifactChannels.includes(channel)) return this.dispatchHostCall(loaded, channel, [payload]);
    const api = this.hostApi(loaded);
    switch (channel) {
      case "ui.showToast":
        await api.ui.showToast(String(payload?.message ?? ""), payload?.level as any);
        return { ok: true };
      case "ui.notify":
        await api.ui.notify({
          title: String(payload?.title ?? "Plugin"),
          body: payload?.body ? String(payload.body) : undefined,
        });
        return { ok: true };
      case "ui.getNotificationPermission":
        return api.ui.getNotificationPermission();
      case "ui.requestNotificationPermission":
        return api.ui.requestNotificationPermission();
      case "ui.showNativeNotification":
        return api.ui.showNativeNotification({
          title: String(payload?.title ?? "Plugin"),
          body: payload?.body ? String(payload.body) : undefined,
        });
      case "ui.closePanel":
        await api.ui.closePanel();
        return { ok: true };
      case "ui.revealView":
        await api.ui.revealView(payload as PluginRevealViewInput);
        return { ok: true };
      case "session.getActive":
        return this.readActiveSession(loaded);
      case "fs.readText":
        return api.fs.readText(String(payload?.path ?? ""));
      case "fs.stat":
        return api.fs.stat(
          String(payload?.path ?? ""),
          typeof payload?.grantId === "string" ? payload.grantId : undefined,
        );
      case "fs.readRange":
        return api.fs.readRange(
          String(payload?.path ?? ""),
          Number(payload?.byteOffset),
          Number(payload?.length),
          typeof payload?.grantId === "string" ? payload.grantId : undefined,
        );
      case "fs.registerDropped":
        return this.registerDroppedFile(
          loaded,
          String(payload?.path ?? ""),
          context?.droppedPath,
        );
      case "fs.readPreview":
        return api.fs.readPreview(String(payload?.path ?? ""), pluginFsReadOptions(payload?.workspacePath));
      case "fs.openDefault":
        await api.fs.openDefault(String(payload?.path ?? ""));
        return { ok: true };
      case "fs.openInBrowser":
        await api.fs.openInBrowser(String(payload?.path ?? ""));
        return { ok: true };
      case "fs.reveal":
        await api.fs.reveal(String(payload?.path ?? ""));
        return { ok: true };
      case "fs.writeText":
        await api.fs.writeText(String(payload?.path ?? ""), String(payload?.content ?? ""));
        return { ok: true };
      case "fs.glob":
        return api.fs.glob(String(payload?.pattern ?? "*"));
      case "fs.list":
        return api.fs.list(String(payload?.path ?? ""), pluginFsReadOptions(payload?.workspacePath));
      // Deleting is not reachable from a panel; choosing a directory is, and
      // has to be, because a "pick a folder" button is panel UI by nature.
      case "fs.requestDirectory":
        return api.fs.requestDirectory();
      case "clipboard.readText":
        return api.clipboard.readText();
      case "clipboard.writeText":
        await api.clipboard.writeText(String(payload?.text ?? ""));
        return { ok: true };
      case "clipboard.getHistory":
        return api.clipboard.getHistory();
      case "shell.openExternal":
        await api.shell.openExternal(String(payload?.url ?? ""));
        return { ok: true };
      case "net.getCapabilities":
        return api.net.getCapabilities();
      case "net.fetch":
        return api.net.fetch({
          url: String(payload?.url ?? ""),
          method: payload?.method ? String(payload.method) : undefined,
          headers: (payload?.headers as Record<string, string> | undefined) ?? undefined,
          body: payload?.body ? String(payload.body) : undefined,
          timeoutMs: typeof payload?.timeoutMs === "number" ? payload.timeoutMs : undefined,
          responseType: payload?.responseType === undefined ? undefined : String(payload.responseType) as "text" | "base64",
          maxResponseBytes: typeof payload?.maxResponseBytes === "number" ? payload.maxResponseBytes : undefined,
          redirect: payload?.redirect,
        });
      case "plugin.getSettings":
        return api.plugin.getSettings();
      case "app.getAppearance":
        return api.app.getAppearance();
      case "app.setTheme":
        await api.app.setTheme(String(payload?.themeId ?? ""));
        return { ok: true };
      case "themes.upsert":
        await api.themes.upsert({
          id: String(payload?.id ?? ""),
          label: String(payload?.label ?? ""),
          base: payload?.base === "light" ? "light" : "dark",
          css: String(payload?.css ?? ""),
        });
        return { ok: true };
      case "themes.remove":
        await api.themes.remove(String(payload?.themeId ?? payload?.id ?? ""));
        return { ok: true };
      case "themes.list":
        return api.themes.list();
      case "themes.setVariables":
        await api.themes.setVariables(
          String(payload?.themeId ?? ""),
          (payload?.values as Record<string, number | string> | undefined) ?? {},
        );
        return { ok: true };
      case "workspace.get":
        return api.workspace.get();
      case "projects.list":
        return api.projects.list();
      case "models.list":
        this.assertPermission(loaded, "models.list");
        return this.dispatchHostCall(loaded, "models.list", []);
      case "browser.navigate":
        return this.invokeBrowser(loaded, "navigate", payload);
      case "browser.action":
        return this.invokeBrowser(loaded, "action", payload);
      case "pi.browser.setAudioMuted":
        this.assertPermission(loaded, "browser.cdp");
        return this.services.browser?.setAudioMutedFromChrome(context?.senderId, payload);
      case "browser.setBounds":
        return this.invokeBrowser(loaded, "setBounds", payload);
      case "browser.setVisible":
        return this.invokeBrowser(loaded, "setVisible", payload);
      case "browser.getState":
        return this.invokeBrowser(loaded, "getState", payload);
      case "browser.openExternal":
        return this.invokeBrowser(loaded, "openExternal", payload);
      case "browser.snapshot":
        return this.invokeBrowser(loaded, "snapshot", payload);
      case "browser.screenshot":
        return this.invokeBrowser(loaded, "screenshot", payload);
      case "browser.click":
        return this.invokeBrowser(loaded, "click", payload);
      case "browser.fill":
        return this.invokeBrowser(loaded, "fill", payload);
      case "browser.evaluate":
        return this.invokeBrowser(loaded, "evaluate", payload);
      case "browser.console":
        return this.invokeBrowser(loaded, "console", payload);
      case "browser.cdp":
        return this.invokeBrowser(loaded, "cdp", payload);
      default:
        // The panel is the plugin's own UI: any channel the host does not
        // implement itself is forwarded to the plugin's onPanelInvoke so
        // plugins can define their own panel↔main-process channels
        // (e.g. the domain manager's "domain.sync" data bridge).
        return forwardToPanel();
    }
  }

  // --- plugin host process plumbing -------------------------------------

  private sendToChild(
    loaded: LoadedPlugin,
    message: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
    options?: { settleOnAbort?: boolean },
  ): Promise<unknown> {
    const child = loaded.child;
    if (!child) {
      return Promise.reject(apiError("NOT_FOUND", `plugin host process gone: ${loaded.manifest.id}`));
    }
    if (signal?.aborted) return Promise.reject(signal.reason);
    const id = `h${loaded.nextCallId++}`;
    return new Promise((resolvePromise, rejectPromise) => {
      let abortFallback: ReturnType<typeof setTimeout> | undefined;
      const cancelChild = (error: Error) => {
        const cancellation = typeof message.invocationId === "string"
          ? { invocationId: message.invocationId }
          : { callId: id };
        try {
          child.postMessage({ t: "cancel", ...cancellation, reason: error.message });
        } catch {
          // The process may already be gone; the host still revokes the call.
        }
      };
      const abort = () => {
        const error = signal?.reason instanceof Error
          ? signal.reason
          : apiError("PLUGIN_TOOL_ABORTED", "Plugin tool execution aborted");
        cancelChild(error);
        if (options?.settleOnAbort) {
          // Give the child a bounded moment to answer with its cleanup result
          // before the caller revokes the invocation's state token.
          if (!abortFallback) {
            abortFallback = setTimeout(() => loaded.pending.get(id)?.reject(error), 2_000);
          }
          return;
        }
        loaded.pending.get(id)?.reject(error);
      };
      const cleanup = () => {
        clearTimeout(timer);
        clearTimeout(abortFallback);
        abortFallback = undefined;
        loaded.pending.delete(id);
        signal?.removeEventListener("abort", abort);
      };
      const timer = setTimeout(() => {
        const error = apiError("TIMEOUT", `plugin ${loaded.manifest.id} did not answer ${String(message.t)}`);
        loaded.pending.get(id)?.reject(error);
        cancelChild(error);
      }, timeoutMs);
      loaded.pending.set(id, {
        resolve: (value) => { cleanup(); resolvePromise(value); },
        reject: (error) => { cleanup(); rejectPromise(error); },
        timer,
      });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        child.postMessage({ ...message, id });
      } catch (error) {
        loaded.pending.get(id)?.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private handleChildMessage(loaded: LoadedPlugin, message: any): void {
    if (!message || typeof message !== "object") return;
    if (message.t === "ping") {
      // Parent-liveness keepalive: the host exits if this round-trip stops.
      loaded.child?.postMessage({ t: "pong", id: message.id });
      return;
    }
    if (message.t === "res") {
      const entry = loaded.pending.get(message.id);
      if (!entry) return;
      loaded.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.ok) entry.resolve(message.value);
      else entry.reject(apiError(message.error?.code ?? "UNKNOWN", message.error?.message ?? "plugin call failed"));
      return;
    }
    if (message.t === "log") {
      this.services.audit?.({
        pluginId: loaded.manifest.id,
        api: "plugin.log",
        level: message.level,
        message: String(message.message ?? ""),
        ts: Date.now(),
      });
      return;
    }
    if (message.t === "call") {
      const userGesture = this.acceptUserGestureToken(
        loaded.manifest.id,
        message.invocationId,
        message.userGestureToken,
      );
      void this.userGestureContext.run(userGesture, () =>
        this.toolInvocations.run(loaded, message.invocationId, async () => {
          if (this.loaded.get(loaded.manifest.id) !== loaded) { throw apiError("PLUGIN_UNLOADED", "Plugin host process is no longer active"); }
          if (this.toolInvocations.current(loaded)?.background && message.api !== "plugin.getSettings") {
            throw apiError("PERMISSION_DENIED", "Host interactions are unavailable inside background tools");
          }
          if (message.api === "ui.refreshContextCard") return this.services.refreshContextCard?.(loaded, message.args?.[0], message.args?.[1]);
          if (typeof message.api === "string" && message.api.startsWith("experts.state.")) {
            if (!this.services.handleExpertStateCall) throw apiError("UNSUPPORTED", "Expert state API unavailable");
            return this.services.handleExpertStateCall(loaded.manifest.id, message.api, message.args ?? []);
          }
          return this.dispatchHostCall(loaded, String(message.api ?? ""), message.args ?? []);
        })
          .then((value) =>
            loaded.child?.postMessage({ t: "res", id: message.id, ok: true, value: value ?? null }),
          )
          .catch((error: PluginApiError) =>
            loaded.child?.postMessage({
              t: "res",
              id: message.id,
              ok: false,
              error: {
                code: pluginCallErrorCode(error),
                message: error?.message ?? String(error),
              },
            }),
          ),
      );
    }
  }

  /**
   * The broker: every plugin API call crosses here, so the permission gateway
   * and the allowlist run in the host, never in plugin-controlled code.
   */
  private async dispatchHostCall(
    loaded: LoadedPlugin,
    api: string,
    args: unknown[],
  ): Promise<unknown> {
    const pluginId = loaded.manifest.id;
    if (artifactChannels.includes(api)) return invokeArtifact(this.services, pluginId, api, args[0], permission => {
      if (loaded.disposing || this.loaded.get(pluginId) !== loaded) throw apiError("PLUGIN_UNLOADED", "Plugin unloaded");
      this.assertPermission(loaded, permission);
    });
    switch (api) {
      case "commands.register": {
        const descriptor = (args[0] ?? {}) as {
          id?: string;
          title?: string;
          keywords?: string[];
          category?: string;
        };
        const id = String(descriptor.id ?? "");
        if (!id) throw apiError("INVALID_ARGUMENT", "command.id is required");
        const existing = this.commands.get(id);
        if (existing && existing.pluginId !== pluginId) {
          throw apiError("CONFLICT", `command is registered by another plugin: ${id}`);
        }
        this.commands.set(id, {
          id,
          title: String(descriptor.title ?? id),
          category: descriptor.category,
          keywords: descriptor.keywords,
          pluginId,
          run: async () => {
            const target = this.loaded.get(pluginId);
            if (!target?.child) throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
            await this.sendToChild(
              target,
              { t: "call", method: "command.run", payload: { id } },
              PLUGIN_COMMAND_TIMEOUT_MS,
            );
          },
        });
        return { ok: true };
      }
      case "commands.unregister": {
        const id = String(args[0] ?? "");
        const command = this.commands.get(id);
        if (command && command.pluginId !== pluginId) {
          throw apiError("PERMISSION_DENIED", `command belongs to another plugin: ${id}`);
        }
        this.commands.delete(id);
        return { ok: true };
      }
      case "keyboard.registerGlobalShortcut": {
        this.assertPermission(loaded, "keyboard.globalShortcut");
        const descriptor = (args[0] ?? {}) as {
          id?: string;
          accelerator?: string;
          command?: string;
        };
        return this.registerShortcut(loaded, {
          id: String(descriptor.id ?? ""),
          accelerator: String(descriptor.accelerator ?? ""),
          command: String(descriptor.command ?? ""),
        });
      }
      case "keyboard.unregisterGlobalShortcut": {
        this.assertPermission(loaded, "keyboard.globalShortcut");
        const registry = this.services.pluginShortcuts;
        if (!registry) {
          throw apiError("UNSUPPORTED", "global shortcuts are unavailable in this host");
        }
        const id = String(args[0] ?? "");
        if (!id) throw apiError("INVALID_ARGUMENT", "shortcut.id is required");
        const removed = registry.unregister(pluginId, id);
        this.services.audit?.({
          pluginId,
          api: "keyboard.globalShortcut.unregister",
          ok: removed,
          ...(removed ? {} : { errorCode: "NOT_FOUND" }),
          ts: Date.now(),
        });
        return { ok: removed };
      }
      case "keyboard.listGlobalShortcuts": {
        this.assertPermission(loaded, "keyboard.globalShortcut");
        const registry = this.services.pluginShortcuts;
        if (!registry) return [];
        return registry.list(pluginId).map((entry) => ({
          id: entry.id,
          accelerator: entry.accelerator,
          command: entry.command,
          registered: true,
        }));
      }
      case "net.websocket.connect": {
        this.assertPermission(loaded, "net.websocket");
        const descriptor = (args[0] ?? {}) as {
          url?: string;
          headers?: Record<string, string>;
          protocols?: string[];
          timeoutMs?: number;
        };
        const url = String(descriptor.url ?? "");
        const registry = this.services.pluginSockets;
        if (!registry) {
          throw apiError("UNSUPPORTED", "real-time connections are unavailable in this host");
        }
        // Same allowlist, same chokepoint: a socket to an undeclared host is
        // refused before the transport is asked to open anything.
        this.assertSocketEgress(loaded, url);
        try {
          const result = await registry.connect({
            pluginId,
            url,
            headers: descriptor.headers,
            protocols: descriptor.protocols,
            timeoutMs:
              typeof descriptor.timeoutMs === "number" ? descriptor.timeoutMs : undefined,
          });
          this.services.audit?.({
            pluginId,
            api: "net.websocket.connect",
            ok: true,
            ts: Date.now(),
            url,
            socketId: result.socketId,
          });
          return result;
        } catch (error) {
          const code =
            error instanceof PluginSocketError ? error.code : "CONNECT_FAILED";
          this.services.audit?.({
            pluginId,
            api: "net.websocket.connect",
            ok: false,
            errorCode: code,
            ts: Date.now(),
            url,
          });
          throw apiError(code, (error as Error).message);
        }
      }
      case "net.websocket.send": {
        this.assertPermission(loaded, "net.websocket");
        const registry = this.services.pluginSockets;
        if (!registry) {
          throw apiError("UNSUPPORTED", "real-time connections are unavailable in this host");
        }
        const descriptor = (args[0] ?? {}) as {
          socketId?: string;
          data?: string | Uint8Array;
        };
        try {
          registry.send({
            pluginId,
            socketId: String(descriptor.socketId ?? ""),
            data: descriptor.data ?? "",
          });
          return { ok: true };
        } catch (error) {
          // Sends are frequent enough that auditing every one would drown the
          // log; only refusals are recorded, and they name no payload.
          if (error instanceof PluginSocketError) {
            this.services.audit?.({
              pluginId,
              api: "net.websocket.send",
              ok: false,
              errorCode: error.code,
              ts: Date.now(),
            });
            throw apiError(error.code, error.message);
          }
          throw error;
        }
      }
      case "net.websocket.close": {
        this.assertPermission(loaded, "net.websocket");
        const registry = this.services.pluginSockets;
        if (!registry) {
          throw apiError("UNSUPPORTED", "real-time connections are unavailable in this host");
        }
        const descriptor = (args[0] ?? {}) as {
          socketId?: string;
          code?: number;
          reason?: string;
        };
        try {
          registry.close({
            pluginId,
            socketId: String(descriptor.socketId ?? ""),
            code: typeof descriptor.code === "number" ? descriptor.code : undefined,
            reason: typeof descriptor.reason === "string" ? descriptor.reason : undefined,
          });
          this.services.audit?.({
            pluginId,
            api: "net.websocket.close",
            ok: true,
            ts: Date.now(),
            socketId: descriptor.socketId,
          });
          return { ok: true };
        } catch (error) {
          const code = error instanceof PluginSocketError ? error.code : "NOT_FOUND";
          this.services.audit?.({
            pluginId,
            api: "net.websocket.close",
            ok: false,
            errorCode: code,
            ts: Date.now(),
          });
          throw apiError(code, (error as Error).message);
        }
      }
      case "agent.setSessionContext": {
        this.assertPermission(loaded, "agent.modelContext");
        if (!loaded.manifest.contributes?.sessionContext) throw apiError("PERMISSION_DENIED", "Undeclared session context");
        const key = args[0];
        if (key !== null && (typeof key !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(key))) {
          throw apiError("INVALID_ARGUMENT", "Invalid session context key");
        }
        if (loaded.sessionContextKey !== (key ?? undefined)) {
          loaded.sessionContextKey = key ?? undefined;
          this.invalidateSessionContext(loaded);
        }
        return { ok: true };
      }
      case "agent.registerTool": {
        this.assertPermission(loaded, "agent.tool.register");
        const descriptor = (args[0] ?? {}) as {
          name?: string;
          description?: string;
          risk?: string;
          schema?: unknown;
          planSafeActions?: unknown;
        };
        const name = String(descriptor.name ?? "");
        if (!name) throw apiError("INVALID_ARGUMENT", "tool.name is required");
        if (descriptor.risk !== undefined && !["low", "medium", "high"].includes(descriptor.risk)) {
          throw apiError("INVALID_ARGUMENT", "Invalid plugin tool risk");
        }
        const fullName = pluginToolName(pluginId, name);
        const planSafeActions = normalizePlanSafeActions(
          descriptor.planSafeActions,
          descriptor.schema,
          name,
        );
        const tool: RegisteredPluginTool = {
          fullName,
          pluginId,
          name,
          description: String(descriptor.description ?? ""),
          risk: descriptor.risk,
          schema: descriptor.schema,
          planSafeActions,
          execute: async (toolArgs, ctx) => {
            // Plan/Goal mode only allows declared plan-safe actions. The
            // runtime normally hides unsafe tools from the model, but the
            // host must still reject a stray call (ADR 0211).
            if (ctx?.mode === "plan" || ctx?.mode === "goal") {
              const allowed = planSafeActions;
              if (allowed.length === 0) {
                throw apiError(
                  "PERMISSION_DENIED",
                  `plugin tool ${name} is not available in ${ctx.mode} mode`,
                );
              }
              const action =
                toolArgs && typeof toolArgs === "object" && !Array.isArray(toolArgs)
                  ? (toolArgs as { action?: unknown }).action
                  : undefined;
              if (typeof action !== "string" || !allowed.includes(action)) {
                throw apiError(
                  "PERMISSION_DENIED",
                  `plugin tool ${name} action ${JSON.stringify(action)} is not allowed in ${ctx.mode} mode`,
                );
              }
            }
            const target = this.loaded.get(pluginId);
            if (!target?.child || target !== loaded || target.disposing) {
              throw apiError("NOT_FOUND", `plugin not loaded: ${pluginId}`);
            }
            const sessionId = String(ctx?.sessionId ?? "");
            const invocation = this.toolInvocations.begin(target, {
              pluginId,
              sessionId,
              toolName: name,
              turnId: ctx?.turnId,
              background: ctx?.background,
              signal: ctx?.signal,
            });
            try {
              return await this.sendToChild(
                  target,
                  {
                    t: "call",
                    method: "tool.execute",
                    invocationId: invocation.id,
                    payload: {
                      name,
                      args: toolArgs,
                      sessionId,
                      ...(ctx?.background ? { runId: ctx.runId, agentId: ctx.agentId, projectId: ctx.projectId } : {}),
                      turnId: ctx?.turnId,
                      mode: ctx?.mode,
                      modelKey: ctx?.modelKey,
                      thinkingLevel: ctx?.thinkingLevel,
                    },
                  },
                  PLUGIN_TOOL_TIMEOUT_MS,
                  invocation.signal,
              );
            } catch (error) {
              this.toolInvocations.cancel(invocation, error);
              throw error;
            } finally {
              this.toolInvocations.finish(invocation);
            }
          },
        };
        const previous = this.tools.get(fullName);
        this.tools.set(fullName, tool);
        if (loaded.manifest.contributes?.sessionContext && (!previous || !isDeepStrictEqual(previous, { ...tool, execute: previous.execute }))) {
          this.invalidateSessionContext(loaded);
        }
        return { ok: true };
      }
      case "agent.unregisterTool": {
        if (this.tools.delete(pluginToolName(pluginId, String(args[0] ?? ""))) && loaded.manifest.contributes?.sessionContext) {
          this.invalidateSessionContext(loaded);
        }
        return { ok: true };
      }
      case "speech.registerAdapter": {
        this.assertPermission(loaded, "speech.adapter.register");
        const descriptor = (args[0] ?? {}) as {
          protocol?: string;
          label?: string;
          roles?: unknown;
        };
        const protocol = String(descriptor.protocol ?? "").trim();
        if (!/^[a-z][a-z0-9._-]{0,63}$/.test(protocol)) {
          throw apiError("INVALID_ARGUMENT", "speech protocol is invalid");
        }
        if ((BUILTIN_SPEECH_PROTOCOL_IDS as readonly string[]).includes(protocol)) {
          throw apiError("CONFLICT", "speech protocol is reserved");
        }
        const existing = this.speechAdapters.get(protocol);
        if (existing && existing.pluginId !== pluginId) {
          throw apiError("CONFLICT", `speech protocol in use: ${protocol}`);
        }
        const roles = Array.isArray(descriptor.roles)
          ? descriptor.roles.filter((role): role is "transcribe" | "synthesize" =>
              role === "transcribe" || role === "synthesize",
            )
          : [];
        if (roles.length === 0) throw apiError("INVALID_ARGUMENT", "speech roles are required");
        this.speechAdapters.set(protocol, {
          protocol,
          label: String(descriptor.label ?? protocol),
          roles: [...new Set(roles)],
          pluginId,
        });
        this.services.audit?.({
          pluginId,
          api: "speech.registerAdapter",
          ok: true,
          ts: Date.now(),
          protocol,
        });
        return { ok: true };
      }
      case "speech.unregisterAdapter": {
        const protocol = String(args[0] ?? "").trim();
        const existing = this.speechAdapters.get(protocol);
        if (existing?.pluginId === pluginId) this.speechAdapters.delete(protocol);
        return { ok: true };
      }
      case "models.list": {
        this.assertPermission(loaded, "models.list");
        const models = (await this.services.listModels?.()) ?? [];
        this.services.audit?.({
          pluginId,
          api: "models.list",
          ok: true,
          count: models.length,
          ts: Date.now(),
        });
        return models;
      }
      case "session.getLlmContext":
        return this.readSessionContext(loaded);
      case "session.getActive":
        return this.readActiveSession(loaded);
      case "session.getActiveDirectory": {
        this.assertPermission(loaded, "fs.read");
        if (loaded.fsPolicy.read?.root !== "workspace" || !this.services.isPluginActiveInProject?.(pluginId)) {
          throw apiError("PERMISSION_DENIED", "active workspace read scope required");
        }
        const directory = await this.services.getActiveDirectory?.(pluginId);
        if (this.loaded.get(pluginId) !== loaded || loaded.disposing || !this.services.isPluginActiveInProject?.(pluginId)) return null;
        this.services.audit?.({ pluginId, api: "session.getActiveDirectory", ok: true, ts: Date.now() });
        return directory ?? null;
      }
      case "session.getAutoTitleContext": {
        this.assertPermission(loaded, "session.autoTitle");
        const input = normalizePluginSessionInput(args[0] ?? {}, "other");
        const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
        if (!sessionId || sessionId.length > 128) {
          throw apiError("INVALID_PARAMS", "sessionId must be a non-empty string");
        }
        if (!this.services.session?.getAutoTitleContext) {
          throw apiError("UNSUPPORTED", "host api not available: session.getAutoTitleContext");
        }
        const context = await this.services.session.getAutoTitleContext(
          loaded.manifest.id,
          { sessionId },
        );
        this.services.audit?.({
          pluginId,
          api,
          ok: true,
          sessionId,
          ts: Date.now(),
        });
        return context;
      }
      case "session.setAutoTitle": {
        this.assertPermission(loaded, "session.autoTitle");
        const input = normalizePluginSessionInput(args[0] ?? {}, "other");
        const sessionId = typeof input.sessionId === "string" ? input.sessionId.trim() : "";
        const expectedTitle = typeof input.expectedTitle === "string" ? input.expectedTitle : "";
        const title = typeof input.title === "string" ? input.title : "";
        if (!sessionId || sessionId.length > 128 || !expectedTitle || !title) {
          throw apiError("INVALID_PARAMS", "sessionId, expectedTitle and title are required");
        }
        if ([...expectedTitle].length > 80 || [...title].length > 80) {
          throw apiError("LIMIT_EXCEEDED", "session title exceeds 80 characters");
        }
        if (!this.services.session?.setAutoTitle) {
          throw apiError("UNSUPPORTED", "host api not available: session.setAutoTitle");
        }
        const result = await this.services.session.setAutoTitle(loaded.manifest.id, {
          sessionId,
          expectedTitle,
          title,
        }) as { updated?: unknown };
        this.services.audit?.({
          pluginId,
          api,
          ok: true,
          sessionId,
          updated: result?.updated === true,
          ts: Date.now(),
        });
        return result;
      }
      case "session.import": {
        this.assertPermission(loaded, "session.import");
        const input = normalizePluginSessionInput(args[0] ?? {}, "import");
        if (input.projectId !== undefined && input.projectId !== null) {
          this.assertPermission(loaded, "project.create");
        }
        const source = this.sessionSource(loaded, input.source);
        input.sourceLabel = source.label;
        if (!this.services.session?.import) {
          throw apiError("UNSUPPORTED", "host api not available: session.import");
        }
        return this.services.session.import(loaded.manifest.id, input);
      }
      case "session.importBatch": {
        this.assertPermission(loaded, "session.import");
        const input = normalizePluginSessionInput(args[0] ?? {}, "batch");
        const items = Array.isArray(input.sessions) ? input.sessions : [];
        if (items.some((item) => item && typeof item === "object" &&
          (item as Record<string, unknown>).projectId !== undefined &&
          (item as Record<string, unknown>).projectId !== null)) {
          this.assertPermission(loaded, "project.create");
        }
        const source = this.sessionSource(loaded, input.source);
        input.sourceLabel = source.label;
        if (!this.services.session?.importBatch) {
          throw apiError("UNSUPPORTED", "host api not available: session.importBatch");
        }
        return this.services.session.importBatch(loaded.manifest.id, input);
      }
      case "project.create": {
        this.assertPermission(loaded, "project.create");
        const input = args[0];
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          throw apiError("INVALID_PARAMS", "project input must be an object");
        }
        const path = (input as Record<string, unknown>).path;
        if (typeof path !== "string" || !path.trim() || [...path].length > 4096) {
          throw apiError("INVALID_PARAMS", "project path must be a non-empty string");
        }
        if (!this.services.project?.create) {
          throw apiError("UNSUPPORTED", "host api not available: project.create");
        }
        return this.services.project.create(loaded.manifest.id, { path: path.trim() });
      }
      case "providers.oauth.prompt": {
        this.assertPermission(loaded, "provider.oauth");
        this.assertHasOAuthProvider(loaded);
        const loginId = args[0];
        const input = args[1];
        if (typeof loginId !== "string" || !loginId || !input || typeof input !== "object") {
          throw apiError("INVALID_ARGUMENT", "provider OAuth prompt requires a loginId and request");
        }
        if (!this.services.providerOAuthPrompt) {
          throw apiError("UNSUPPORTED", "provider OAuth prompts are unavailable in this host");
        }
        this.services.audit?.({ pluginId, api, ok: true, ts: Date.now(), kind: "prompt" });
        return this.services.providerOAuthPrompt(pluginId, loginId, input as PluginProviderOAuthPrompt);
      }
      case "providers.oauth.notify": {
        this.assertPermission(loaded, "provider.oauth");
        this.assertHasOAuthProvider(loaded);
        const loginId = args[0];
        const event = args[1];
        if (typeof loginId !== "string" || !loginId || !event || typeof event !== "object") {
          throw apiError("INVALID_ARGUMENT", "provider OAuth notification requires a loginId and event");
        }
        if (!this.services.providerOAuthNotify) {
          throw apiError("UNSUPPORTED", "provider OAuth notifications are unavailable in this host");
        }
        const kind = (event as { kind?: unknown }).kind;
        if (!new Set(["info", "authUrl", "deviceCode", "progress"]).has(String(kind))) {
          throw apiError("INVALID_ARGUMENT", "unsupported provider OAuth event");
        }
        this.services.audit?.({ pluginId, api, ok: true, ts: Date.now(), kind });
        return this.services.providerOAuthNotify(pluginId, loginId, event as PluginProviderOAuthEvent);
      }
      case "session.list": {
        const scope = this.assertSessionScope(loaded, "read", api);
        const input = normalizePluginSessionInput(args[0] ?? {}, "other");
        // A declared source only bounds the `.own` importer; `.all` reaches every
        // session but has no source declaration to check it against.
        if (scope === "own" && input.source !== undefined) {
          this.sessionSource(loaded, input.source);
        }
        if (!this.services.session?.list) {
          throw apiError("UNSUPPORTED", "host api not available: session.list");
        }
        return this.services.session.list(loaded.manifest.id, { ...input, scope });
      }
      case "session.get": {
        const scope = this.assertSessionScope(loaded, "read", api);
        const input = normalizePluginSessionInput(args[0] ?? {}, "other");
        if (!this.services.session?.get) {
          throw apiError("UNSUPPORTED", "host api not available: session.get");
        }
        return this.services.session.get(loaded.manifest.id, { ...input, scope });
      }
      case "session.listMessages": {
        const scope = this.assertSessionScope(loaded, "read", api);
        const input = normalizePluginSessionInput(args[0] ?? {}, "other");
        if (!this.services.session?.listMessages) {
          throw apiError("UNSUPPORTED", "host api not available: session.listMessages");
        }
        return this.services.session.listMessages(loaded.manifest.id, { ...input, scope });
      }
      case "session.rename": {
        const scope = this.assertSessionScope(loaded, "update", api);
        const input = normalizePluginSessionInput(args[0] ?? {}, "other");
        if (!this.services.session?.rename) {
          throw apiError("UNSUPPORTED", "host api not available: session.rename");
        }
        return this.services.session.rename(loaded.manifest.id, { ...input, scope });
      }
      case "session.delete": {
        const scope = this.assertSessionScope(loaded, "delete", api);
        const input = normalizePluginSessionInput(args[0] ?? {}, "other");
        if (!this.services.session?.delete) {
          throw apiError("UNSUPPORTED", "host api not available: session.delete");
        }
        return this.services.session.delete(loaded.manifest.id, { ...input, scope });
      }
      // Message-level writes (ADR 0339). These have no `.own` form: rewriting a
      // transcript is only ever an `.all` capability, so each case names its
      // grant directly.
      case "session.appendMessage": {
        const scope = this.assertSessionWriteScope(loaded, "appendMessage", api);
        const input = normalizePluginMessageWriteInput(args[0] ?? {}, "message");
        if (!this.services.session?.appendMessage) {
          throw apiError("UNSUPPORTED", "host api not available: session.appendMessage");
        }
        return this.services.session.appendMessage(loaded.manifest.id, { ...input, scope });
      }
      case "session.replaceMessages": {
        const scope = this.assertSessionWriteScope(loaded, "replaceMessages", api);
        const input = normalizePluginMessageWriteInput(args[0] ?? {}, "messages");
        if (!this.services.session?.replaceMessages) {
          throw apiError("UNSUPPORTED", "host api not available: session.replaceMessages");
        }
        return this.services.session.replaceMessages(loaded.manifest.id, { ...input, scope });
      }
      case "session.deleteMessage": {
        const scope = this.assertSessionWriteScope(loaded, "deleteMessage", api);
        const input = normalizePluginMessageWriteInput(args[0] ?? {}, "messageId");
        if (!this.services.session?.deleteMessage) {
          throw apiError("UNSUPPORTED", "host api not available: session.deleteMessage");
        }
        return this.services.session.deleteMessage(loaded.manifest.id, { ...input, scope });
      }
      case "session.truncateFrom": {
        const scope = this.assertSessionWriteScope(loaded, "truncateFrom", api);
        const input = normalizePluginMessageWriteInput(args[0] ?? {}, "truncate");
        if (!this.services.session?.truncateFrom) {
          throw apiError("UNSUPPORTED", "host api not available: session.truncateFrom");
        }
        return this.services.session.truncateFrom(loaded.manifest.id, { ...input, scope });
      }
      case "usage.listTurns": {
        // Read-only completed-turn facts (spec 07-plugins/03 §usage): flat
        // counters and identifiers, no message body, no write path. Every
        // dashboard shape stays the plugin's own computation.
        this.assertPermission(loaded, "usage.read");
        const input = normalizePluginUsageListTurnsInput(args[0]);
        if (!this.services.usage?.listTurns) {
          throw apiError("UNSUPPORTED", "host api not available: usage.listTurns");
        }
        return this.services.usage.listTurns(loaded.manifest.id, input);
      }
      case "agent.run": {
        this.assertPermission(loaded, "agent.run");
        if (this.inFlightTool(pluginId)) throw apiError("PERMISSION_DENIED", "Nested runs are unavailable");
        if (!this.services.runAgent) throw apiError("UNSUPPORTED", "agent.run unavailable");
        return this.runs.start(loaded, pluginId, args[0], this.services.runAgent, {
          active: () => !this.disposed && !loaded.disposing && this.loaded.get(pluginId) === loaded,
          scoped: path => this.services.pluginActiveInProject?.(pluginId, path) === true,
          declaredLow: name => loaded.manifest.contributes?.agentTools?.some(t => t.name === name && t.risk === "low") === true,
          emit: typeof args[1] === "string" && args[1].length <= 32
            ? event => loaded.child?.postMessage({ t: "run-event", key: args[1], event }) : undefined,
          granted: permission => loaded.permissions.has(permission),
          lookup: name => this.tools.get(name),
          audit: entry => this.services.audit?.(entry),
        });
      }
      case "agent.complete": {
        return this.runAgentComplete(loaded, (args[0] ?? {}) as PluginCompleteInput);
      }
      default: {
        if (!HOST_API_ALLOWLIST.has(api)) {
          this.services.audit?.({
            pluginId,
            api,
            ok: false,
            errorCode: "UNSUPPORTED",
            ts: Date.now(),
          });
          throw apiError("UNSUPPORTED", `host api not available: ${api}`);
        }
        const [group, member] = api.split(".");
        const target = (this.hostApi(loaded) as any)[group]?.[member];
        if (typeof target !== "function") {
          throw apiError("UNSUPPORTED", `host api not available: ${api}`);
        }
        return target(...args);
      }
    }
  }

  private handleChildExit(loaded: LoadedPlugin, code: number): void {
    this.runs.cancel(loaded);
    this.toolInvocations.cancelOwner(loaded, "Plugin host process exited");
    if (loaded.disposing) return;
    if (this.loaded.get(loaded.manifest.id) !== loaded) return;
    const pluginId = loaded.manifest.id;
    // The exit code is the diagnosis for a crash report: a Windows hard fault
    // (0xC0000005 and friends) and a plugin's own process.exit(1) are different
    // bugs. Do not copy plugin stdout/stderr into user-visible errors or crash
    // audit records because plugin output may contain workspace data or secrets.
    const detail = childExitLabel(code);
    const exitCode = childExitUnsigned(code);
    const exitCodeHex = childExitHex(code);
    const parentUnresponsive = exitCode === PLUGIN_HOST_PARENT_UNRESPONSIVE_EXIT_CODE;
    const reason = parentUnresponsive ? ("parent-unresponsive" as const) : undefined;
    this.rejectPending(
      loaded,
      apiError(
        "PLUGIN_CRASHED",
        `plugin host process exited: ${pluginId} (${detail})`,
      ),
    );
    this.clearContributions(pluginId);
    this.loaded.delete(pluginId);
    void this.services.closePanel(pluginId);
    this.services.audit?.({
      pluginId,
      api: "plugin.crash",
      ok: false,
      errorCode: "PLUGIN_CRASHED",
      exitCode,
      ...(exitCodeHex ? { exitCodeHex } : {}),
      ...(reason ? { reason } : {}),
      ts: Date.now(),
    });
    // A host that gave up on a stalled parent is reloaded below; only show the
    // "stopped unexpectedly" toast for exits the user has to act on.
    if (!parentUnresponsive) this.showCrashToast(loaded);
    this.services.onPluginCrash?.({
      pluginId,
      name: loaded.manifest.name,
      exitCode,
      ...(exitCodeHex ? { exitCodeHex } : {}),
      ...(reason ? { reason } : {}),
    });
    const declared = this.declaredServices(loaded);
    if (!declared.length && !parentUnresponsive) return;
    const restartable =
      parentUnresponsive ||
      (loaded.permissions.has("background.service") &&
        declared.some((service) => service.autoRestart !== false));
    this.crashSupervisor.supervise({
      loaded,
      codeLabel: detail,
      parentUnresponsive,
      restartable,
    });
  }

  private showCrashToast(loaded: LoadedPlugin): void {
    this.services.showToast(`Plugin stopped unexpectedly: ${loaded.manifest.name}`, "error");
  }
  private rejectPending(loaded: LoadedPlugin, error: Error): void {
    for (const entry of loaded.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    loaded.pending.clear();
  }

  /**
   * Index `contributes.globalShortcuts` after load. The declarative path only
   * takes accelerators whose command the plugin has actually registered in
   * this session: a shortcut that cannot reach its own command would be dead
   * weight in the registry, and refusing it keeps `listGlobalShortcuts` from
   * reporting a binding that does nothing. A refusal never fails the load.
   */
  private registerDeclaredShortcuts(loaded: LoadedPlugin): void {
    const registry = this.services.pluginShortcuts;
    const declared = loaded.manifest.contributes?.globalShortcuts ?? [];
    if (!registry || declared.length === 0) return;
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("keyboard.globalShortcut")) {
      this.services.audit?.({
        pluginId,
        api: "keyboard.globalShortcut.register",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        ts: Date.now(),
      });
      return;
    }
    for (const entry of declared) {
      if (!entry.default) continue;
      if (this.commands.get(entry.command)?.pluginId !== pluginId) {
        this.services.audit?.({
          pluginId,
          api: "keyboard.globalShortcut.register",
          ok: false,
          errorCode: "NOT_FOUND",
          ts: Date.now(),
          command: entry.command,
        });
        continue;
      }
      this.registerShortcut(loaded, {
        id: entry.id,
        accelerator: entry.default,
        command: entry.command,
      });
    }
  }

  /**
   * The one registration path for both the declarative contribution and
   * `pi.keyboard.registerGlobalShortcut`. The registry decides conflicts; this
   * method adds the ownership check, the audit entry, and the result shape.
   */
  private registerShortcut(
    loaded: LoadedPlugin,
    request: { id: string; accelerator: string; command: string },
  ): {
    id: string;
    accelerator: string;
    command: string;
    registered: boolean;
    error?: string;
  } {
    const pluginId = loaded.manifest.id;
    const registry = this.services.pluginShortcuts;
    if (!registry) {
      throw apiError("UNSUPPORTED", "global shortcuts are unavailable in this host");
    }
    if (!request.id) throw apiError("INVALID_ARGUMENT", "shortcut.id is required");
    if (!request.accelerator) {
      throw apiError("INVALID_ARGUMENT", "shortcut.accelerator is required");
    }
    if (!request.command) {
      throw apiError("INVALID_ARGUMENT", "shortcut.command is required");
    }
    // A shortcut is not a way around command ownership: only the plugin's own
    // commands are reachable, exactly as in the command palette.
    if (this.commands.get(request.command)?.pluginId !== pluginId) {
      throw apiError(
        "INVALID_ARGUMENT",
        `shortcut command is not registered by this plugin: ${request.command}`,
      );
    }
    try {
      const entry = registry.register({
        pluginId,
        id: request.id,
        accelerator: request.accelerator,
        command: request.command,
      });
      this.services.audit?.({
        pluginId,
        api: "keyboard.globalShortcut.register",
        ok: true,
        ts: Date.now(),
        accelerator: entry.accelerator,
        command: entry.command,
      });
      return {
        id: entry.id,
        accelerator: entry.accelerator,
        command: entry.command,
        registered: true,
      };
    } catch (error) {
      // A refused registration is an answer, not an exception: the plugin gets
      // the code so it can fall back to another accelerator.
      const code =
        error instanceof PluginShortcutError ? error.code : "SHORTCUT_UNAVAILABLE";
      this.services.audit?.({
        pluginId,
        api: "keyboard.globalShortcut.register",
        ok: false,
        errorCode: code,
        ts: Date.now(),
        accelerator: request.accelerator,
        command: request.command,
      });
      return {
        id: request.id,
        accelerator: request.accelerator,
        command: request.command,
        registered: false,
        error: code,
      };
    }
  }

  /**
   * Host-called when the operating system reports a registered accelerator.
   * Only the owner's own command is reachable, and a failure is audited: a
   * system-wide key that silently does nothing is worse than a logged error.
   */
  async triggerPluginShortcut(entry: PluginShortcutEntry): Promise<void> {
    const command = this.commands.get(entry.command);
    if (!command || command.pluginId !== entry.pluginId) {
      this.services.audit?.({
        pluginId: entry.pluginId,
        api: "keyboard.globalShortcut.trigger",
        ok: false,
        errorCode: "NOT_FOUND",
        ts: Date.now(),
        command: entry.command,
      });
      return;
    }
    try {
      await command.run();
    } catch (error) {
      this.services.audit?.({
        pluginId: entry.pluginId,
        api: "keyboard.globalShortcut.trigger",
        ok: false,
        errorCode: (error as PluginApiError).code ?? "PLUGIN_ERROR",
        ts: Date.now(),
        command: entry.command,
      });
    }
  }

  private clearContributions(pluginId: string): void {
    for (const [id, cmd] of this.commands) {
      if (cmd.pluginId === pluginId) this.commands.delete(id);
    }
    for (const [name, tool] of this.tools) {
      if (tool.pluginId === pluginId) this.tools.delete(name);
    }
    for (const [protocol, adapter] of this.speechAdapters) {
      if (adapter.pluginId === pluginId) this.speechAdapters.delete(protocol);
    }
    for (const [id, skill] of this.skills) {
      if (skill.pluginId === pluginId) this.skills.delete(id);
    }
    let droppedExtension = false;
    for (const [id, extension] of this.agentExtensions) {
      if (extension.pluginId === pluginId) {
        this.agentExtensions.delete(id);
        droppedExtension = true;
      }
    }
    if (droppedExtension) this.services.agentExtensionsChanged?.();
    for (const [id, theme] of this.themes) {
      if (theme.pluginId === pluginId) this.themes.delete(id);
    }
    // A gone plugin must stop serving its assets; the handler resolves through
    // this map only, so clearing it revokes every `plugin-asset:` URL at once.
    this.themeAssets.delete(pluginId);
    this.themeAssetGroups.delete(pluginId);
    // Closing the client kills the stdio child / drops the HTTP session, so a
    // disabled plugin leaves no process behind.
    for (const client of this.mcpClients.get(pluginId) ?? []) {
      try {
        client.close();
      } catch {
        // Teardown is best effort; a wedged transport must not block unload.
      }
    }
    this.mcpClients.delete(pluginId);
    // A gone plugin cannot receive: drop its routes so publishers stop paying
    // the fan-out cost, and reset its publish window.
    for (const [id, subscription] of this.busSubscriptions) {
      if (subscription.pluginId === pluginId) this.busSubscriptions.delete(id);
    }
    this.busRate.delete(pluginId);
    // A system-wide accelerator outlives every renderer, so it is released on
    // the same path that clears commands — disable, unload, and crash alike.
    this.services.pluginShortcuts?.releasePlugin(pluginId);
    // Same for a real-time connection: the host owns the socket, so a plugin
    // that is gone keeps neither the connection nor the frames still arriving.
    this.services.pluginSockets?.releasePlugin(pluginId);
  }

  /**
   * Index `contributes.skills` after the plugin loaded. Skills are declarative
   * (no code runs), so the manifest is the whole source of truth; the child
   * process is not consulted.
   *
   * Skills predate the permission gate, so a plugin that declares them without
   * `agent.prompt.inject` still loads — it just teaches the agent nothing.
   */
  /**
   * Index `contributes.agentExtensions`. The modules are loaded by the agent
   * sidecar at the next turn, so this only validates paths and records
   * ownership. Without `agent.extension` the plugin loads but contributes no
   * module, mirroring how skills behave without `agent.prompt.inject`.
   */
  private registerAgentExtensions(loaded: LoadedPlugin): void {
    const declared = loaded.manifest.contributes?.agentExtensions ?? [];
    if (!declared.length) return;
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("agent.extension")) {
      this.services.audit?.({
        pluginId,
        api: "plugin.agentExtensions.skipped",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        count: declared.length,
        ts: Date.now(),
      });
      return;
    }
    let changed = false;
    for (const relative of declared) {
      const entry = resolveInsidePlugin(loaded.path, String(relative ?? "").trim());
      if (!entry || !existsSync(entry)) {
        this.services.audit?.({
          pluginId,
          api: "plugin.agentExtensions.skipped",
          ok: false,
          errorCode: "NOT_FOUND",
          ts: Date.now(),
        });
        continue;
      }
      let id = entry;
      try {
        id = realpathSync(entry);
      } catch {
        // Fall back to the resolved path; the sidecar reports a load error.
      }
      this.agentExtensions.set(id, {
        id,
        pluginId,
        pluginName: loaded.manifest.name,
        entry,
        root: loaded.path,
      });
      changed = true;
    }
    if (changed) this.services.agentExtensionsChanged?.();
  }

  private registerSkills(loaded: LoadedPlugin): void {
    const declared = loaded.manifest.contributes?.skills ?? [];
    if (!declared.length) return;
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("agent.prompt.inject")) {
      this.services.audit?.({
        pluginId,
        api: "plugin.skills.skipped",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        count: declared.length,
        ts: Date.now(),
      });
      return;
    }

    let accepted = 0;
    for (const entry of declared) {
      if (accepted >= MAX_SKILLS_PER_PLUGIN) {
        this.services.audit?.({
          pluginId,
          api: "plugin.skills.skipped",
          ok: false,
          errorCode: "LIMIT_EXCEEDED",
          count: declared.length - accepted,
          ts: Date.now(),
        });
        break;
      }
      const contrib: PluginSkillContrib =
        typeof entry === "string" ? { path: entry } : entry;
      const relative = String(contrib.path ?? "").trim();
      if (!relative) continue;
      const skillPath = resolveInsidePlugin(loaded.path, relative);
      if (!skillPath || !existsSync(skillPath)) {
        this.skipSkill(pluginId, relative, "NOT_FOUND");
        continue;
      }
      let raw: string;
      try {
        const stats = statSync(skillPath);
        if (stats.size > MAX_SKILL_BYTES) {
          this.skipSkill(pluginId, relative, "TOO_LARGE");
          continue;
        }
        raw = readFileSync(skillPath, "utf8");
      } catch {
        this.skipSkill(pluginId, relative, "READ_FAILED");
        continue;
      }
      const parsed = parseSkillFrontmatter(raw);
      if (!parsed.body) {
        this.skipSkill(pluginId, relative, "EMPTY");
        continue;
      }
      const skillId = String(contrib.id ?? "").trim() || skillIdFromPath(relative);
      const id = pluginSkillId(pluginId, skillId);
      if (this.skills.has(id)) {
        this.skipSkill(pluginId, relative, "DUPLICATE");
        continue;
      }
      const description = (contrib.description ?? parsed.description ?? "").trim();
      this.skills.set(id, {
        id,
        pluginId,
        skillId,
        name: (contrib.name ?? parsed.name ?? skillId).trim() || skillId,
        description:
          description.length > MAX_SKILL_DESCRIPTION_CHARS
            ? `${description.slice(0, MAX_SKILL_DESCRIPTION_CHARS - 1).trimEnd()}…`
            : description,
        path: skillPath,
        bytes: Buffer.byteLength(raw, "utf8"),
      });
      accepted += 1;
    }
    if (accepted) {
      this.services.audit?.({
        pluginId,
        api: "plugin.skills.register",
        ok: true,
        count: accepted,
        ts: Date.now(),
      });
    }
  }

  private skipSkill(pluginId: string, path: string, errorCode: string): void {
    this.services.audit?.({
      pluginId,
      api: "plugin.skills.skipped",
      ok: false,
      errorCode,
      path,
      ts: Date.now(),
    });
  }

  /**
   * Index `contributes.themes`. Like skills this is declarative, but the CSS is
   * read and sanitized here so a bad sheet never reaches the renderer: the
   * shell injects the stored text with no further filtering.
   */
  private registerThemes(loaded: LoadedPlugin): void {
    const declared = loaded.manifest.contributes?.themes ?? [];
    if (!declared.length) return;
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("ui.theme")) {
      this.services.audit?.({
        pluginId,
        api: "plugin.themes.skipped",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        count: declared.length,
        ts: Date.now(),
      });
      return;
    }

    // The native window background is a separate grant: a plugin may contribute
    // themes and ask for neither, and a plugin that asked without the grant is
    // audited rather than silently ignored.
    const windowAppearanceDeclared =
      loaded.manifest.contributes?.windowAppearance !== undefined;
    const windowBackground = loaded.permissions.has("ui.window.appearance")
      ? resolveWindowBackground(loaded.manifest.contributes?.windowAppearance)
      : undefined;
    const windowCornerRadius = loaded.permissions.has("ui.window.appearance")
      ? resolveWindowCornerRadius(loaded.manifest.contributes?.windowAppearance)
      : undefined;
    if (windowAppearanceDeclared && !loaded.permissions.has("ui.window.appearance")) {
      this.services.audit?.({
        pluginId,
        api: "plugin.themes.skipped",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        message: "contributes.windowAppearance requires ui.window.appearance",
        ts: Date.now(),
      });
    }

    let accepted = 0;
    for (const contrib of declared) {
      const themeId = String(contrib?.id ?? "").trim();
      const relative = String(contrib?.path ?? "").trim();
      if (!themeId || !relative) continue;
      if (!THEME_LOCAL_ID_PATTERN.test(themeId)) {
        this.skipTheme(pluginId, themeId, "INVALID_ID");
        continue;
      }
      const cssPath = resolveInsidePlugin(loaded.path, relative);
      if (!cssPath || !existsSync(cssPath)) {
        this.skipTheme(pluginId, themeId, "NOT_FOUND");
        continue;
      }
      let raw: string;
      try {
        raw = readFileSync(cssPath, "utf8");
      } catch {
        this.skipTheme(pluginId, themeId, "READ_FAILED");
        continue;
      }
      // Declared assets are the only relative references this theme may make;
      // each one is rewritten to the host scheme so the sheet never carries a
      // path the renderer would resolve itself.
      const assets = resolveThemeAssets(loaded.path, contrib.assets ?? []);
      if (assets.dropped) {
        this.skipTheme(
          pluginId,
          themeId,
          "INVALID_ASSET",
          `${assets.dropped} declared asset(s) ignored`,
        );
      }
      const sanitized = sanitizeThemeCss(raw, THEME_CSS_MAX_BYTES, (target) => {
        const normalized = normalizeThemeAssetPath(target);
        if (!normalized || !assets.files.has(normalized)) return null;
        return themeAssetUrl(pluginId, normalized);
      });
      if (!sanitized.ok) {
        this.skipTheme(pluginId, themeId, "INVALID_CSS", sanitized.error);
        continue;
      }
      const id = pluginThemeId(pluginId, themeId);
      if (this.themes.has(id)) {
        this.skipTheme(pluginId, themeId, "DUPLICATE");
        continue;
      }
      // The registry is per plugin and the resolver above is per theme: a sheet
      // only reaches its own declarations, while the handler can serve any
      // asset this plugin is allowed to have.
      let registry = this.themeAssets.get(pluginId);
      if (!registry) {
        registry = new Map();
        this.themeAssets.set(pluginId, registry);
      }
      for (const [assetPath, absolute] of assets.files) registry.set(assetPath, absolute);
      let assetGroups = this.themeAssetGroups.get(pluginId);
      if (!assetGroups) {
        assetGroups = new Map();
        this.themeAssetGroups.set(pluginId, assetGroups);
      }
      assetGroups.set(themeId, new Map(assets.files));
      this.themes.set(id, {
        id,
        pluginId,
        themeId,
        label: String(contrib.label ?? "").trim() || themeId,
        base: contrib.base === "light" ? "light" : "dark",
        css: sanitized.css,
        ...(contrib.variables?.length
          ? { variablesCss: this.themeVariablesCss(loaded, id, contrib.variables) }
          : {}),
        ...(windowBackground ? { windowBackground } : {}),
        ...(windowCornerRadius !== undefined ? { windowCornerRadius } : {}),
      });
      accepted += 1;
    }
    if (accepted) {
      this.services.audit?.({
        pluginId,
        api: "plugin.themes.register",
        ok: true,
        count: accepted,
        ts: Date.now(),
      });
    }
  }

  private themeVariablesCss(
    loaded: LoadedPlugin,
    themeId: string,
    declarations: readonly PluginThemeVariableContrib[],
  ): string {
    const values = this.readThemeVariableValues(loaded, themeId);
    try {
      return formatPluginThemeVariables(
        themeId,
        declarations,
        normalizePluginThemeVariableValues(declarations, values),
      );
    } catch {
      // An old/corrupt private record cannot make a declared theme unavailable.
      return formatPluginThemeVariables(
        themeId,
        declarations,
        normalizePluginThemeVariableValues(declarations, {}),
      );
    }
  }

  private readThemeVariableValues(loaded: LoadedPlugin, themeId: string): Record<string, unknown> {
    try {
      const file = join(this.pluginDataDir(loaded.manifest.id), "settings.json");
      const settings = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      const all = settings?.[THEME_VARIABLES_SETTINGS_KEY];
      return all && typeof all === "object" && !Array.isArray(all) && all[themeId] && typeof all[themeId] === "object"
        ? all[themeId] as Record<string, unknown>
        : {};
    } catch {
      return {};
    }
  }

  private skipTheme(
    pluginId: string,
    themeId: string,
    errorCode: string,
    message?: string,
  ): void {
    this.services.audit?.({
      pluginId,
      api: "plugin.themes.skipped",
      ok: false,
      errorCode,
      themeId,
      ...(message ? { message } : {}),
      ts: Date.now(),
    });
  }

  /**
   * Connect the plugin's declared MCP servers and publish their tools under the
   * plugin's own namespace, so they travel the existing `plugin_*` tool path
   * with no extra routing (ADR 0038).
   *
   * A server that fails to answer is audited and contributes no tools; the
   * plugin still loads, and the next tool call retries the handshake.
   */
  private async registerMcpServers(
    loaded: LoadedPlugin,
    isCancelled: () => boolean = () =>
      this.disposed || loaded.disposing || this.loaded.get(loaded.manifest.id) !== loaded,
  ): Promise<void> {
    const declared = loaded.manifest.contributes?.mcpServers ?? [];
    if (!declared.length) return;
    const pluginId = loaded.manifest.id;
    // Credentials come from the plugin's own settings, never from host env.
    let settings: Record<string, unknown> = {};
    try {
      settings = await this.hostApi(loaded).plugin.getSettings();
    } catch {
      settings = {};
    }

    if (isCancelled()) return;

    const clients: McpServerClient[] = [];
    const pendingTools: Array<{ fullName: string; tool: RegisteredPluginTool }> = [];
    const closeClients = () => {
      for (const client of clients) {
        try {
          client.close();
        } catch {
          // Teardown is best effort; a stale generation must leave nothing open.
        }
      }
      clients.length = 0;
    };
    for (const raw of declared) {
      if (isCancelled()) {
        closeClients();
        return;
      }
      if (clients.length >= MAX_MCP_SERVERS_PER_PLUGIN) {
        this.services.audit?.({
          pluginId,
          api: "plugin.mcp.skipped",
          ok: false,
          errorCode: "LIMIT_EXCEEDED",
          count: declared.length - clients.length,
          ts: Date.now(),
        });
        break;
      }
      const parsed = validateMcpServer(raw);
      if (!parsed.ok) {
        this.skipMcpServer(pluginId, String((raw as { id?: unknown })?.id ?? ""), "PLUGIN_INVALID", parsed.error);
        continue;
      }
      const server = parsed.server;
      const permission =
        server.transport === "stdio" ? "mcp.server.local" : "mcp.server.remote";
      if (!loaded.permissions.has(permission)) {
        this.skipMcpServer(pluginId, server.id, "PERMISSION_DENIED", `missing ${permission}`);
        continue;
      }
      // An http MCP endpoint is an outbound channel like any other, so it
      // answers to the same egress decision as pi.net.fetch: the allowlist,
      // plus the install-time net.anyHost grant.
      if (server.transport === "http") {
        const url = String(server.url ?? "");
        if (!isNetUrlAllowedWithGrant(url, this.netEgressGrant(loaded))) {
          this.skipMcpServer(
            pluginId,
            server.id,
            "PERMISSION_DENIED",
            `endpoint not in manifest.net.domains: ${url}`,
          );
          continue;
        }
      }
      const refs = resolveMcpRefs(
        server.transport === "stdio" ? server.env : server.headers,
        settings,
      );
      if (!refs.ok) {
        this.skipMcpServer(pluginId, server.id, "CONFIG_MISSING", refs.error);
        continue;
      }

      const client = new McpServerClient({
        pluginId,
        rootPath: loaded.path,
        server,
        values: refs.values,
        audit: this.services.audit,
        ...this.services.mcp,
        // Re-check every redirect, not only the manifest's initial endpoint.
        assertUrlAllowed: (url) => this.assertEgress(loaded, url, "plugin.mcp.redirect"),
      });
      clients.push(client);
      let tools: Awaited<ReturnType<McpServerClient["connect"]>> = [];
      try {
        tools = await client.connect();
      } catch {
        // The client already audited the failure; leave the server toolless.
        continue;
      }
      if (isCancelled()) {
        closeClients();
        return;
      }
      for (const tool of tools) {
        const name = pluginMcpToolKey(server.id, tool.name);
        const fullName = pluginToolName(pluginId, name);
        pendingTools.push({
          fullName,
          tool: {
            fullName,
            pluginId,
            name,
            description:
              tool.description ?? `${server.label ?? server.id} tool "${tool.name}" (MCP)`,
            // Remote code the desktop cannot inspect; never silently auto-approved.
            risk: "medium",
            mcpPermission: permission,
            schema: tool.inputSchema,
            execute: async (toolArgs, ctx) => this.mcpCalls.run(
              ctx?.sessionId,
              (signal) => client.callTool(tool.name, toolArgs, signal, ctx?.beforeDispatch),
              ctx?.signal,
            ),
          },
        });
      }
    }
    if (!clients.length) return;
    if (isCancelled()) {
      closeClients();
      return;
    }
    loaded.mcpClients = clients;
    this.mcpClients.set(pluginId, clients);
    for (const { fullName, tool } of pendingTools) {
      this.tools.set(fullName, tool);
    }
  }

  private skipMcpServer(
    pluginId: string,
    serverId: string,
    errorCode: string,
    message?: string,
  ): void {
    this.services.audit?.({
      pluginId,
      api: "plugin.mcp.skipped",
      ok: false,
      errorCode,
      serverId,
      ...(message ? { message } : {}),
      ts: Date.now(),
    });
  }

  /** Declared resident services, capped so one plugin cannot hold many workers. */
  private declaredServices(loaded: LoadedPlugin): PluginServiceContrib[] {
    const declared = loaded.manifest.contributes?.services ?? [];
    return declared.slice(0, MAX_SERVICES_PER_PLUGIN);
  }

  /**
   * Start the plugin's resident services once `onLoad` returned, so the plugin
   * has had its chance to call `pi.services.register` (spec 07 §5).
   *
   * A service that refuses to start is marked failed and left alone: the plugin
   * itself stays loaded, because its commands and tools may still work.
   */
  private async startServices(loaded: LoadedPlugin): Promise<void> {
    const all = loaded.manifest.contributes?.services ?? [];
    if (!all.length) return;
    const pluginId = loaded.manifest.id;
    if (!loaded.permissions.has("background.service")) {
      this.services.audit?.({
        pluginId,
        api: "plugin.services.skipped",
        ok: false,
        errorCode: "PERMISSION_DENIED",
        count: all.length,
        ts: Date.now(),
      });
      return;
    }
    if (all.length > MAX_SERVICES_PER_PLUGIN) {
      this.services.audit?.({
        pluginId,
        api: "plugin.services.skipped",
        ok: false,
        errorCode: "LIMIT_EXCEEDED",
        count: all.length - MAX_SERVICES_PER_PLUGIN,
        ts: Date.now(),
      });
    }
    const restarts = this.crashSupervisor.attempts(pluginId);
    const isActive = () =>
      !this.disposed && !loaded.disposing && this.loaded.get(pluginId) === loaded;
    for (const service of this.declaredServices(loaded)) {
      if (!isActive()) return;
      const label = service.label || service.id;
      this.setServiceState({
        pluginId,
        serviceId: service.id,
        label,
        state: "starting",
        restarts,
      });
      try {
        await this.sendToChild(
          loaded,
          { t: "call", method: "service.start", payload: { id: service.id } },
          SERVICE_START_TIMEOUT_MS,
        );
        if (!isActive()) return;
        this.setServiceState({
          pluginId,
          serviceId: service.id,
          label,
          state: "running",
          restarts,
        });
        this.services.audit?.({
          pluginId,
          api: "plugin.service.start",
          ok: true,
          serviceId: service.id,
          ts: Date.now(),
        });
      } catch (error) {
        if (!isActive()) return;
        this.setServiceState({
          pluginId,
          serviceId: service.id,
          label,
          state: "failed",
          restarts,
          message: (error as Error).message,
        });
        this.services.audit?.({
          pluginId,
          api: "plugin.service.start",
          ok: false,
          serviceId: service.id,
          errorCode: (error as PluginApiError).code ?? "SERVICE_START_FAILED",
          message: (error as Error).message,
          ts: Date.now(),
        });
      }
    }
    // Surviving the grace window means the backoff can start from zero again.
    if (restarts > 0 && isActive()) this.crashSupervisor.markHealthy(pluginId);
  }

  /** Ask the child to stop its services, then forget them: the plugin is going. */
  private async stopServices(loaded: LoadedPlugin): Promise<void> {
    const pluginId = loaded.manifest.id;
    for (const service of this.declaredServices(loaded)) {
      if (this.loaded.get(pluginId) !== loaded) return;
      const key = serviceStateKey(pluginId, service.id);
      const current = this.serviceStates.get(key);
      if (!current) continue;
      if (current.state === "running" || current.state === "starting") {
        try {
          await this.sendToChild(
            loaded,
            { t: "call", method: "service.stop", payload: { id: service.id } },
            PLUGIN_HOOK_TIMEOUT_MS,
          );
        } catch {
          // The child is killed right after this; a stuck stop must not block.
        }
      }
      if (this.loaded.get(pluginId) !== loaded) return;
      this.serviceStates.delete(key);
      this.services.onServiceChange?.({ ...current, state: "stopped", updatedAt: Date.now() });
      this.services.audit?.({
        pluginId,
        api: "plugin.service.stop",
        ok: true,
        serviceId: service.id,
        ts: Date.now(),
      });
    }
  }

  private markServices(
    loaded: LoadedPlugin,
    state: PluginServiceStatus["state"],
    restarts: number,
    message?: string,
  ): void {
    for (const service of this.declaredServices(loaded)) {
      this.setServiceState({
        pluginId: loaded.manifest.id,
        serviceId: service.id,
        label: service.label || service.id,
        state,
        restarts,
        ...(message ? { message } : {}),
      });
    }
  }

  private setServiceState(status: Omit<PluginServiceStatus, "updatedAt">): void {
    const next: PluginServiceStatus = { ...status, updatedAt: Date.now() };
    this.serviceStates.set(serviceStateKey(status.pluginId, status.serviceId), next);
    this.services.onServiceChange?.(next);
  }

  private loadEpoch(pluginId: string): number {
    return this.loadEpochs.get(pluginId) ?? 0;
  }

  /**
   * Fan one message out to the plugins subscribed to its topic (spec 07 §3).
   *
   * The publisher is excluded: a plugin talking to itself needs no bus, and
   * echoing its own messages back is a surprising default. Delivery is
   * fire-and-forget — a slow or wedged subscriber must never stall the sender.
   */
  private async busPublish(
    loaded: LoadedPlugin,
    topic: unknown,
    payload?: unknown,
  ): Promise<{ ok: true; delivered: number }> {
    const pluginId = loaded.manifest.id;
    this.assertPermission(loaded, "bus.publish");
    const name = String(topic ?? "");
    if (!isValidBusTopic(name)) {
      throw apiError("INVALID_ARGUMENT", `invalid bus topic: ${name}`);
    }
    if (!busTopicAllowed(loaded.manifest.contributes?.bus?.publish, name)) {
      this.auditBus(pluginId, "bus.publish", false, name, "TOPIC_NOT_DECLARED");
      throw apiError("PERMISSION_DENIED", `topic not declared for publish: ${name}`);
    }
    let encoded: string;
    try {
      encoded = JSON.stringify(payload ?? null);
    } catch {
      throw apiError("INVALID_ARGUMENT", "bus payload is not serializable");
    }
    if (Buffer.byteLength(encoded, "utf8") > MAX_BUS_PAYLOAD_BYTES) {
      this.auditBus(pluginId, "bus.publish", false, name, "PAYLOAD_TOO_LARGE");
      throw apiError("INVALID_ARGUMENT", "bus payload too large");
    }
    if (this.busRateExceeded(pluginId)) {
      this.auditBus(pluginId, "bus.publish", false, name, "RATE_LIMITED");
      throw apiError("RATE_LIMITED", "bus publish rate exceeded");
    }

    const message = {
      topic: name,
      from: pluginId,
      payload: payload ?? undefined,
      at: new Date().toISOString(),
    };
    let delivered = 0;
    for (const subscription of this.busSubscriptions.values()) {
      if (subscription.pluginId === pluginId) continue;
      if (!matchesBusTopic(subscription.pattern, name)) continue;
      const target = this.loaded.get(subscription.pluginId);
      if (!target?.child || target.disposing) continue;
      try {
        target.child.postMessage({
          t: "event",
          event: "bus.message",
          subscriptionId: subscription.id,
          message,
        });
        delivered += 1;
      } catch {
        // The subscriber is going away; its subscription dies with it.
      }
    }
    this.services.audit?.({
      pluginId,
      api: "plugin.bus.publish",
      ok: true,
      topic: name,
      delivered,
      ts: Date.now(),
    });
    return { ok: true, delivered };
  }

  private async busSubscribe(
    loaded: LoadedPlugin,
    pattern: unknown,
  ): Promise<{ subscriptionId: string; pattern: string }> {
    const pluginId = loaded.manifest.id;
    this.assertPermission(loaded, "bus.subscribe");
    const name = String(pattern ?? "");
    if (!isValidBusTopicPattern(name)) {
      throw apiError("INVALID_ARGUMENT", `invalid bus topic pattern: ${name}`);
    }
    if (!busSubscribeAllowed(loaded.manifest.contributes?.bus?.subscribe, name)) {
      this.auditBus(pluginId, "bus.subscribe", false, name, "TOPIC_NOT_DECLARED");
      throw apiError("PERMISSION_DENIED", `topic not declared for subscribe: ${name}`);
    }
    let held = 0;
    for (const subscription of this.busSubscriptions.values()) {
      if (subscription.pluginId === pluginId) held += 1;
    }
    if (held >= MAX_BUS_SUBSCRIPTIONS_PER_PLUGIN) {
      this.auditBus(pluginId, "bus.subscribe", false, name, "LIMIT_EXCEEDED");
      throw apiError("LIMIT_EXCEEDED", "too many bus subscriptions");
    }
    const id = `bus${this.nextBusSubscription++}`;
    this.busSubscriptions.set(id, { id, pluginId, pattern: name });
    this.auditBus(pluginId, "bus.subscribe", true, name);
    return { subscriptionId: id, pattern: name };
  }

  private async busUnsubscribe(
    loaded: LoadedPlugin,
    subscriptionId: unknown,
  ): Promise<{ ok: true }> {
    const id = String(subscriptionId ?? "");
    const subscription = this.busSubscriptions.get(id);
    // Only the owner may drop a subscription, and dropping twice is fine.
    if (subscription && subscription.pluginId === loaded.manifest.id) {
      this.busSubscriptions.delete(id);
      this.auditBus(loaded.manifest.id, "bus.unsubscribe", true, subscription.pattern);
    }
    return { ok: true };
  }

  /** Rolling publish window per plugin; the first publish opens the window. */
  private busRateExceeded(pluginId: string): boolean {
    const now = Date.now();
    const record = this.busRate.get(pluginId);
    if (!record || now - record.windowStart >= BUS_RATE_WINDOW_MS) {
      this.busRate.set(pluginId, { windowStart: now, count: 1 });
      return false;
    }
    record.count += 1;
    return record.count > MAX_BUS_PUBLISH_PER_WINDOW;
  }

  private auditBus(
    pluginId: string,
    api: string,
    ok: boolean,
    topic: string,
    errorCode?: string,
  ): void {
    this.services.audit?.({
      pluginId,
      api: `plugin.${api}`,
      ok,
      topic,
      ...(errorCode ? { errorCode } : {}),
      ts: Date.now(),
    });
  }

  /**
   * The plugin's egress allowlist. A malformed `net.domains` degrades to "no
   * egress" rather than "all egress": validateManifest already rejects it at
   * install, so reaching this fallback means the manifest changed underneath us.
   */
  private netDomains(loaded: LoadedPlugin): string[] {
    const parsed = parseNetDomains(loaded.manifest.net?.domains);
    return parsed.ok ? (parsed.domains ?? []) : [];
  }

  /**
   * The plugin's egress decision input: its allowlist plus whether the user
   * granted `net.anyHost` at install. One shape for every chokepoint so the
   * grant means the same thing everywhere.
   */
  private netEgressGrant(loaded: LoadedPlugin): PluginNetEgressGrant {
    return {
      domains: this.netDomains(loaded),
      anyHost: loaded.permissions.has("net.anyHost"),
    };
  }

  /**
   * Confine one outbound URL to the allowlist. Reading a secret only becomes a
   * leak when it can leave, so every host-owned egress path funnels through
   * here — an undeclared `net.domains` means nothing leaves at all, unless the
   * install-time `net.anyHost` grant lifted the allowlist.
   */
  private assertEgress(loaded: LoadedPlugin, url: string, api: string): void {
    const grant = this.netEgressGrant(loaded);
    if (isNetUrlAllowedWithGrant(url, grant)) return;
    this.refuseEgress(loaded, url, api, grant.domains);
  }

  /**
   * The socket half of the same check: `ws` and `wss` are admissible schemes,
   * the allowlist and the audit entry are identical, and refusing here means
   * the transport never opens a connection to an undeclared host.
   */
  private assertSocketEgress(loaded: LoadedPlugin, url: string): void {
    const grant = this.netEgressGrant(loaded);
    if (isNetSocketUrlAllowedWithGrant(url, grant)) return;
    this.refuseEgress(loaded, url, "net.websocket.connect", grant.domains);
  }

  /** One refusal path for both schemes: same audit shape, same message. */
  private refuseEgress(
    loaded: LoadedPlugin,
    url: string,
    api: string,
    domains: readonly string[],
  ): void {
    let host = url;
    try {
      host = new URL(url).hostname || url;
    } catch {
      // Keep the raw value; the audit entry is more useful than a parse error.
    }
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api,
      ok: false,
      errorCode: "PERMISSION_DENIED",
      url,
      ts: Date.now(),
    });
    throw apiError(
      "PERMISSION_DENIED",
      domains.length
        ? `host not in manifest.net.domains: ${host}`
        : `plugin declares no manifest.net.domains; ${host} is unreachable`,
    );
  }

  /**
   * Forward one socket event to the plugin that owns the socket, when it is
   * still loaded. A frame that arrives after unload is dropped rather than
   * queued for a process that no longer exists.
   */
  deliverSocketEvent(pluginId: string, event: PluginSocketEvent): void {
    const loaded = this.loaded.get(pluginId);
    if (!loaded?.child) return;
    // Addressed to the owner only: frames are one plugin's data and must never
    // reach another plugin's process, which a fan-out would do.
    try {
      loaded.child.postMessage({
        t: "event",
        event: `net:websocket:${event.type}`,
        args: [event],
      });
    } catch (error) {
      this.services.audit?.({
        pluginId,
        api: "net.websocket.deliver",
        ok: false,
        errorCode: "PLUGIN_UNREACHABLE",
        message: (error as Error).message,
        ts: Date.now(),
      });
    }
  }

  private inFlightTool(pluginId: string): PluginToolInvocation | undefined {
    const loaded = this.loaded.get(pluginId);
    return loaded ? this.toolInvocations.current(loaded) : undefined;
  }

  private completeRateExceeded(pluginId: string): boolean {
    const now = Date.now();
    const current = this.completeRate.get(pluginId);
    if (!current || now - current.windowStart >= COMPLETE_RATE_WINDOW_MS) {
      this.completeRate.set(pluginId, { windowStart: now, count: 1 });
      return false;
    }
    current.count += 1;
    return current.count > MAX_COMPLETES_PER_WINDOW;
  }

  private async readActiveSession(loaded: LoadedPlugin): Promise<PluginActiveSession | null> {
    if (!this.services.getActiveSession) {
      throw apiError("UNSUPPORTED", "host api not available: session.getActive");
    }
    // A project-scoped plugin is not part of another project's conversation, so
    // it does not get to read which session that project has open.
    if (!this.services.isPluginActiveInProject?.(loaded.manifest.id)) {
      throw apiError("PERMISSION_DENIED", "plugin is not active in this project");
    }
    const snapshot = this.services.getActiveSession();
    this.services.audit?.({ pluginId: loaded.manifest.id, api: "session.getActive", ok: true, ts: Date.now() });
    return snapshot;
  }

  /**
   * `ui.revealView`: open one of the plugin's own views — a work panel tab in
   * a session's work panel, or a sidebar page in the center area.
   *
   * The plugin names a view and a subject; the host decides where the view
   * appears. Every refusal here replaces a guess: `ui.view` must be held, a
   * `viewId` must resolve to exactly one declared view, a subject must stay
   * bounded, and a named session must still be the one the user is looking at.
   * A work-panel tab belongs to a session, so a stale request would open a
   * panel nobody is watching — refusing it is the whole point of the call. A
   * sidebar page is a navigation destination: it can be opened from the
   * plugin process or a bridge call without a gesture (focus-neutral), needs
   * no active session when global, and the shell derives any project or
   * session page from the current selection. Only a trusted user gesture
   * raises the main window.
   */
  private async revealPluginView(
    loaded: LoadedPlugin,
    input?: PluginRevealViewInput,
  ): Promise<void> {
    this.assertPermission(loaded, "ui.view");
    const declared = loaded.manifest.contributes?.views ?? [];
    const docked = workPanelViews(declared);
    const pages = sidebarViews(declared);
    if (docked.length === 0 && pages.length === 0) {
      throw apiError("NOT_FOUND", "plugin does not declare a view");
    }
    if (!this.services.isPluginActiveInProject?.(loaded.manifest.id)) {
      throw apiError("PERMISSION_DENIED", "plugin is not active in this project");
    }
    const requested = typeof input?.viewId === "string" ? input.viewId.trim() : "";
    // Naming `viewId` may reach either placement. Omitting it keeps the work
    // panel rule first (one docked view wins even beside sidebar pages), then
    // falls back to the sole sidebar page when the plugin docks nothing.
    const view = requested
      ? declared.find((candidate) => candidate?.id === requested)
      : docked.length === 1
        ? docked[0]
        : docked.length === 0 && pages.length === 1
          ? pages[0]
          : undefined;
    if (!view) {
      throw apiError(
        requested ? "NOT_FOUND" : "INVALID_ARGUMENT",
        requested
          ? `plugin has no view: ${requested}`
          : "viewId is required when the plugin declares more than one view",
      );
    }
    const placement: PluginViewPlacement = pages.includes(view) ? "sidebar" : "workPanel";
    // Gesture provenance comes solely from `userGestureContext` (panel bridge
    // context, or a validated `userGestureToken` from the host process). A
    // background call still navigates to the page, without raising the window.
    const userGesture = this.userGestureContext.getStore() === true;
    const location = typeof input?.location === "string" ? input.location.trim() : "";
    if (location.length > MAX_VIEW_LOCATION_CHARS) {
      throw apiError(
        "INVALID_ARGUMENT",
        `location must be at most ${MAX_VIEW_LOCATION_CHARS} characters`,
      );
    }
    const named = typeof input?.sessionId === "string" ? input.sessionId.trim() : "";
    const active = this.services.getActiveSession?.() ?? null;
    if (named && active?.sessionId !== named) {
      throw apiError("INVALID_ARGUMENT", "the session is no longer the active one");
    }
    let sessionId: string | null = null;
    if (placement === "workPanel") {
      sessionId = named || active?.sessionId || "";
      if (!sessionId) {
        throw apiError("INVALID_ARGUMENT", "no session is active");
      }
    }
    if (!this.services.revealView) {
      throw apiError("UNSUPPORTED", "host api not available: ui.revealView");
    }
    await this.services.revealView({
      pluginId: loaded.manifest.id,
      viewId: view.id,
      placement,
      sessionId,
      location: location || null,
      ...(userGesture ? { userGesture: true } : {}),
    });
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "ui.revealView",
      ok: true,
      ts: Date.now(),
    });
  }
  /**
   * `pi.composer.suggest`: one line into the composer of the session the user
   * is looking at (`composer.suggest`, ADR 0333).
   *
   * The plugin names the session and the turn its text answers. Nothing here
   * can fail the plugin for a place that will not show it: the text is shaped
   * rather than refused, and "not shown" comes back as a reason the plugin can
   * log. What does throw is a broken call — no session id, no text left after
   * shaping, a lifetime that is not a number — like every other host API.
   */
  private async suggestComposer(
    loaded: LoadedPlugin,
    input?: PluginComposerSuggestInput,
  ): Promise<PluginComposerSuggestResult> {
    this.assertPermission(loaded, "composer.suggest");
    const raw = input && typeof input === "object" ? input : ({} as PluginComposerSuggestInput);
    const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
    if (!sessionId || sessionId.length > MAX_SESSION_ID_CHARS) {
      throw apiError("INVALID_PARAMS", "sessionId must be a non-empty string");
    }
    const turnId = typeof raw.turnId === "string" ? raw.turnId.trim() : "";
    if (turnId.length > MAX_SESSION_ID_CHARS) {
      throw apiError("INVALID_PARAMS", "turnId must be at most 128 characters");
    }
    const text = composerSuggestionText(raw.text);
    if (!text) throw apiError("INVALID_PARAMS", "text must contain at least one visible character");
    const ttlMs = composerSuggestionTtl(raw.ttlMs);
    // A plugin scoped to another project is not part of this conversation, so
    // it does not get to write into the composer the user is looking at.
    if (!this.services.isPluginActiveInProject?.(loaded.manifest.id)) {
      return { shown: false, reason: "session-not-visible" };
    }
    if (!this.services.suggestComposer) {
      throw apiError("UNSUPPORTED", "host api not available: composer.suggest");
    }
    const result = await this.services.suggestComposer({
      pluginId: loaded.manifest.id,
      sessionId,
      ...(turnId ? { turnId } : {}),
      text,
      ttlMs,
    });
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "composer.suggest",
      ok: true,
      sessionId,
      shown: result.shown,
      ...(result.shown ? {} : { reason: result.reason }),
      ts: Date.now(),
    });
    return result;
  }

  /**
   * `pi.composer.clearSuggestion`: drop the caller's own line. Nothing is shown
   * when it is already gone, so the answer never depends on what the shell had.
   */
  private clearComposerSuggestion(
    loaded: LoadedPlugin,
    input?: PluginComposerClearSuggestionInput,
  ): { ok: true } {
    this.assertPermission(loaded, "composer.suggest");
    const sessionId = typeof input?.sessionId === "string" ? input.sessionId.trim() : "";
    if (sessionId.length > MAX_SESSION_ID_CHARS) {
      throw apiError("INVALID_PARAMS", "sessionId must be at most 128 characters");
    }
    this.services.clearComposerSuggestion?.(loaded.manifest.id, sessionId || undefined);
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "composer.clearSuggestion",
      ok: true,
      sessionId: sessionId || null,
      ts: Date.now(),
    });
    return { ok: true };
  }


  private async readSessionContext(loaded: LoadedPlugin): Promise<PluginLlmContext> {
    this.assertPermission(loaded, "session.read");
    const inFlight = this.inFlightTool(loaded.manifest.id);
    const sessionId = inFlight?.sessionId?.trim() ?? "";
    if (!sessionId) {
      throw apiError("INVALID_ARGUMENT", "session context is only available during tool execution");
    }
    if (!this.services.getSessionContext) {
      throw apiError("UNSUPPORTED", "host api not available: session.getLlmContext");
    }
    const stripToolName = inFlight?.toolName
      ? pluginToolName(loaded.manifest.id, inFlight.toolName)
      : undefined;
    const context = await this.services.getSessionContext(sessionId, stripToolName);
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "session.getLlmContext",
      ok: true,
      sessionId,
      count: context.messages.length,
      truncated: context.truncated,
      ts: Date.now(),
    });
    return context;
  }

  private async runAgentComplete(
    loaded: LoadedPlugin,
    input: PluginCompleteInput,
  ): Promise<PluginCompleteResult> {
    this.assertPermission(loaded, "agent.complete");
    const modelKey = String(input.modelKey ?? "").trim();
    if (!modelKey || !modelKey.includes("/")) {
      throw apiError("INVALID_ARGUMENT", "modelKey must be providerId/modelId");
    }
    const system = typeof input.system === "string" ? input.system : "";
    if (system.length > MAX_COMPLETE_SYSTEM_CHARS) {
      throw apiError("INVALID_ARGUMENT", "system prompt exceeds 32 KiB");
    }
    const messages = Array.isArray(input.messages) ? input.messages : [];
    const messageChars = messages.reduce(
      (sum, message) => sum + String(message?.content ?? "").length,
      0,
    );
    if (messageChars > MAX_COMPLETE_MESSAGE_CHARS) {
      throw apiError("INVALID_ARGUMENT", "messages exceed 200k characters");
    }
    if (this.completeRateExceeded(loaded.manifest.id)) {
      this.services.audit?.({
        pluginId: loaded.manifest.id,
        api: "agent.complete",
        ok: false,
        errorCode: "RATE_LIMITED",
        ts: Date.now(),
      });
      throw apiError("RATE_LIMITED", "plugin completion rate exceeded");
    }
    const includeSessionContext = input.includeSessionContext === true;
    if (includeSessionContext) {
      this.assertPermission(loaded, "session.read");
    }
    const inFlight = this.inFlightTool(loaded.manifest.id);
    if (includeSessionContext && !inFlight?.sessionId) {
      throw apiError("INVALID_ARGUMENT", "session context is only available during tool execution");
    }
    if (!this.services.complete) {
      throw apiError("UNSUPPORTED", "host api not available: agent.complete");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PLUGIN_COMPLETE_TIMEOUT_MS);
    let result: PluginCompleteResult;
    try {
      result = await this.services.complete({
        modelKey,
        thinkingLevel: input.thinkingLevel,
        system: system || undefined,
        messages,
        includeSessionContext,
        sessionId: inFlight?.sessionId,
        stripToolName: inFlight?.toolName
          ? pluginToolName(loaded.manifest.id, inFlight.toolName)
          : undefined,
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        this.services.audit?.({
          pluginId: loaded.manifest.id,
          api: "agent.complete",
          ok: false,
          errorCode: "TIMEOUT",
          ts: Date.now(),
        });
        throw apiError("TIMEOUT", "plugin completion timed out");
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "agent.complete",
      ok: true,
      modelKey: result.modelKey,
      systemChars: system.length,
      messageChars,
      outputChars: result.text.length,
      usage: result.usage,
      ts: Date.now(),
    });
    return result;
  }

  /**
   * Per-plugin data directory. Host-owned; the fs API cannot reach it.
   *
   * Electron main publishes the resolved data directory to
   * `PI_DESKTOP_DATA_DIR` at boot, so this reads the installation's own root
   * and a development host never writes plugin data into the packaged
   * profile's tree (D236).
   */
  private pluginDataDir(pluginId: string): string {
    const root = desktopDataDir();
    return join(root, "plugins", "data", pluginId.replace(/[^a-zA-Z0-9._-]/g, "_"));
  }

  private browserSessionId(pluginId?: string): string | undefined {
    const invocation = pluginId ? this.inFlightTool(pluginId) : undefined;
    if (!invocation) return undefined;
    const sessionId = invocation.sessionId.trim();
    if (!sessionId) throw apiError("INVALID_ARGUMENT", "Browser tool calls require a session.");
    return sessionId;
  }

  private async invokeBrowser(
    loaded: LoadedPlugin,
    method: string,
    payload?: Record<string, unknown>,
  ): Promise<unknown> {
    this.assertPermission(loaded, "browser.cdp");
    const context = loaded.manifest.id === "pi.browser" && typeof payload?.sessionId === "string" && typeof payload?.tabId === "string"
      ? { sessionId: payload.sessionId, tabId: payload.tabId } : undefined;
    const api = this.hostApi(loaded, context).browser;
    switch (method) {
      case "navigate":
        return api.navigate({
          url: payload?.url != null ? String(payload.url) : undefined,
          path: payload?.path != null ? String(payload.path) : undefined,
        });
      case "action": {
        const action = payload?.action;
        if (isBrowserAction(action)) api.action(action);
        return { ok: true };
      }
      case "setBounds":
        return api.setBounds(payload);
      case "setVisible":
        api.setVisible(payload?.visible === true);
        return { ok: true };
      case "getState":
        return api.getState();
      case "openExternal":
        api.openExternal();
        return { ok: true };
      case "snapshot":
        return api.snapshot();
      case "screenshot":
        return api.screenshot({ fullPage: payload?.fullPage === true });
      case "click":
        await api.click(String(payload?.uid ?? ""));
        return { ok: true };
      case "fill":
        await api.fill(String(payload?.uid ?? ""), String(payload?.text ?? ""));
        return { ok: true };
      case "evaluate":
        return api.evaluate(String(payload?.expression ?? ""));
      case "console":
        return api.console(
          typeof payload?.limit === "number" ? payload.limit : undefined,
        );
      case "cdp":
        return api.cdp(String(payload?.method ?? ""), payload?.params);
      default:
        throw apiError("UNSUPPORTED", `host api not available: browser.${method}`);
    }
  }

  private assertPermission(loaded: LoadedPlugin, perm: string): void {
    this.toolInvocations.current(loaded);
    if (!loaded.permissions.has(perm)) {
      this.services.audit?.({
        pluginId: loaded.manifest.id,
        api: perm,
        ok: false,
        errorCode: "PERMISSION_DENIED",
        ts: Date.now(),
      });
      throw apiError("PERMISSION_DENIED", `missing permission: ${perm}`);
    }
  }

  /**
   * Resolve and audit the session-data scope for one call (ADR 0339).
   *
   * `*.all` is a separate grant from `*.own`, never a widening of it, and it
   * wins when a manifest declares both. The audit line records the scope that
   * actually authorised the call, which is what lets an operator tell an
   * imported-session read from a read of the user's own conversation.
   */
  /**
   * #2377: refuse a targeted desktop.control session read whose target session
   * belongs to a project the caller's activation scope excludes. Resolved from
   * durable metadata rather than the live runtime map. Unknown metadata is
   * checked as null so project-scoped callers fail closed. Hosts without a
   * scope service retain their existing global behavior.
   */
  private async assertDesktopSessionScope(
    pluginId: string,
    operation: string,
    args: readonly unknown[],
  ): Promise<void> {
    if (operation === SESSION_LIST_DESKTOP_OPERATION) return;
    if (!SESSION_READ_DESKTOP_OPERATIONS.has(operation)) return;
    const activeInProject = this.services.pluginActiveInProject;
    if (!activeInProject) return;
    const sessionId = desktopSessionTargetId(args);
    if (!sessionId) return;
    const projectPath = this.services.resolveSessionProjectPath
      ? await this.services.resolveSessionProjectPath(sessionId)
      : this.services.getWorkspacePathForSession?.(sessionId) ?? null;
    if (activeInProject(pluginId, projectPath)) return;
    this.services.audit?.({
      pluginId,
      api: "desktop.invoke",
      operation,
      ok: false,
      errorCode: "PERMISSION_DENIED",
      reason: "scope",
      ts: Date.now(),
    });
    throw apiError(
      "PERMISSION_DENIED",
      `${operation} targets a session outside this plugin's activation scope`,
    );
  }

  /**
   * #2377: hold the activation-scope line on the results of a desktop.control
   * session read. `session/list` loses the sessions whose project the caller's
   * scope excludes, so a project-scoped plugin never learns which sessions
   * another project has open — the same guarantee `session.getActive` and the
   * #1754 fan-out enforce on their channels.
   */
  private scopeDesktopSessionResult(
    pluginId: string,
    operation: string,
    result: unknown,
  ): unknown {
    if (operation !== SESSION_LIST_DESKTOP_OPERATION) return result;
    const activeInProject = this.services.pluginActiveInProject;
    if (!activeInProject) return result;
    const sessions = (result as { sessions?: unknown[] } | null | undefined)?.sessions;
    if (!Array.isArray(sessions)) return result;
    const scoped = sessions.filter((session) =>
      activeInProject(
        pluginId,
        (session as { projectPath?: string | null } | null)?.projectPath ?? null,
      ),
    );
    if (scoped.length !== sessions.length) {
      this.services.audit?.({
        pluginId,
        api: "desktop.invoke",
        operation,
        ok: true,
        scope: "filtered",
        total: sessions.length,
        returned: scoped.length,
        ts: Date.now(),
      });
    }
    return { ...(result as Record<string, unknown>), sessions: scoped };
  }

  private assertSessionScope(
    loaded: LoadedPlugin,
    verb: SessionAccessVerb,
    api: string,
  ): SessionAccessScope {
    this.toolInvocations.current(loaded);
    const scope = resolveSessionScope(loaded.permissions, verb);
    if (!scope) {
      const own = `session.${verb}.own`;
      const all = `session.${verb}.all`;
      this.services.audit?.({
        pluginId: loaded.manifest.id,
        api,
        ok: false,
        errorCode: "PERMISSION_DENIED",
        required: `${own}|${all}`,
        ts: Date.now(),
      });
      throw apiError("PERMISSION_DENIED", `missing permission: ${own} or ${all}`);
    }
    this.auditSessionCall(loaded, api, scope);
    return scope;
  }

  /**
   * Message-level writes have no `.own` form, so the grant is named exactly.
   * `key` picks the grant from the one policy table in `plugin-session-access`.
   */
  private assertSessionWriteScope(
    loaded: LoadedPlugin,
    key: SessionWriteApi,
    api: string,
  ): SessionAccessScope {
    this.assertPermission(loaded, SESSION_WRITE_GRANTS[key]);
    this.auditSessionCall(loaded, api, "all");
    return "all";
  }

  private auditSessionCall(
    loaded: LoadedPlugin,
    api: string,
    scope: "own" | "all",
  ): void {
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api,
      ok: true,
      scope,
      ts: Date.now(),
    });
  }

  private assertHasOAuthProvider(loaded: LoadedPlugin): void {
    const providers = (loaded.manifest.contributes?.providers ?? []) as PluginProviderContrib[];
    if (!providers.some((provider) => provider.authKind === "oauth")) {
      throw apiError("PERMISSION_DENIED", "provider OAuth requires a declared OAuth provider");
    }
  }

  private sessionSource(
    loaded: LoadedPlugin,
    rawSource: unknown,
  ): { id: string; label?: string } {
    const source = typeof rawSource === "string" ? rawSource.trim() : "";
    const entry = (loaded.manifest.contributes?.sessionSources ?? []).find(
      (candidate) => candidate.id === source,
    );
    if (!entry) {
      throw apiError("PERMISSION_DENIED", "session source is not declared by the manifest");
    }
    return {
      id: entry.id,
      label: resolvePluginLocalizedString(entry.label, this.services.getLocale?.(), entry.id),
    };
  }

  /**
   * Turn a real panel drop into a one-file, read-only grant. The panel host
   * proves the gesture; this method still re-resolves and rechecks the path so
   * a symlink or a protected file cannot turn that gesture into broader reach.
   */
  private registerDroppedFile(
    loaded: LoadedPlugin,
    requestPath: string,
    droppedPath?: string,
  ): { grantId: string } {
    this.assertPermission(loaded, "fs.read");
    if (!droppedPath || !isAbsolute(requestPath) || resolve(requestPath) !== resolve(droppedPath)) {
      this.auditFs(loaded, "read", requestPath, "PERMISSION_DENIED");
      throw apiError("PERMISSION_DENIED", "file was not dropped into this plugin panel");
    }
    let full: string;
    try {
      full = realpathSync(requestPath);
      if (!statSync(full).isFile()) throw new Error("not a file");
    } catch {
      this.auditFs(loaded, "read", requestPath, "NOT_FOUND");
      throw apiError("NOT_FOUND", `cannot register dropped file: ${requestPath}`);
    }
    if (this.isProtectedPath(full) || isDeniedFsPath(normalizeFsPath(full))) {
      this.auditFs(loaded, "read", requestPath, "PERMISSION_DENIED");
      throw apiError("PERMISSION_DENIED", "dropped path is reserved by the app");
    }
    const grantId = randomUUID();
    loaded.dropGrants.set(grantId, { fullPath: full, requestPath: resolve(requestPath) });
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: "fs.registerDropped",
      ok: true,
      ts: Date.now(),
      path: `<dropped>/${basename(full)}`,
    });
    return { grantId };
  }

  /**
   * The directory one fs call resolves against.
   *
   * A `userSelected` mode keeps the directory the user picked. Every other mode
   * resolves the project of the session that invoked the tool: two sessions can
   * sit on two projects at once, so the visible workspace is a fallback only --
   * for a panel call, which has no tool session, and for a session the host has
   * not launched yet.
   */
  private fsRoot(loaded: LoadedPlugin, rule: PluginFsRule): string | null {
    if (rule.root === "userSelected") return loaded.userRoot ?? null;
    const sessionId = this.inFlightTool(loaded.manifest.id)?.sessionId.trim() || undefined;
    return pluginWorkspacePath(this.services, sessionId);
  }

  private remoteFsRead(loaded: LoadedPlugin, operation: "list" | "preview", ref: string, options?: PluginFsReadOptions) {
    this.assertPermission(loaded, "fs.read");
    const rule = loaded.fsPolicy.read ?? { root: "workspace", scope: [] };
    return readRemotePluginFiles({
      workspacePath: this.fsRoot(loaded, rule), currentWorkspacePath: () => this.fsRoot(loaded, rule),
      isActive: () => this.loaded.get(loaded.manifest.id) === loaded,
      scope: rule.scope, read: this.services.readRemoteWorkspaceFiles,
      audit: (entry) => this.services.audit?.({ ...entry, pluginId: loaded.manifest.id }),
    }, operation, ref, options);
  }

  private assertFileWorkspace(loaded: LoadedPlugin, options?: PluginFsReadOptions): void {
    if (!options) return;
    if (this.loaded.get(loaded.manifest.id) !== loaded) throw apiError("PLUGIN_UNLOADED", "The plugin was unloaded during the file request");
    const rule = loaded.fsPolicy.read ?? { root: "workspace", scope: [] };
    if (this.fsRoot(loaded, rule) !== options.workspacePath) throw apiError("WORKSPACE_CHANGED", "The file view's workspace has changed");
  }

  private captureFileWorkspace(loaded: LoadedPlugin, options?: PluginFsReadOptions): PluginFsReadOptions {
    this.assertPermission(loaded, "fs.read");
    this.assertFileWorkspace(loaded, options);
    const rule = loaded.fsPolicy.read ?? { root: "workspace", scope: [] };
    const workspacePath = this.fsRoot(loaded, rule);
    if (!workspacePath) throw apiError("NOT_FOUND", "No workspace is open");
    return { workspacePath };
  }

  /**
   * Resolve one file request and decide whether it may proceed.
   *
   * Four gates in a fixed order, because each one is only sound behind the
   * previous: the permission says the plugin may touch files at all;
   * containment says the path is really inside its root (through links, not
   * just lexically); the deny-list refuses credentials under every grant; and
   * only then does the declared scope -- or the user -- decide.
   */
  private async resolveFsRequest(
    loaded: LoadedPlugin,
    mode: PluginFsMode,
    requestPath: string,
    options: { create?: boolean; dropGrantId?: string } = {},
  ): Promise<{ full: string; rel: string; root: string }> {
    this.assertPermission(loaded, `fs.${mode}`);
    if (typeof options.dropGrantId === "string") {
      if (mode !== "read") {
        throw apiError("PERMISSION_DENIED", "dropped-file grants are read-only");
      }
      const grant = loaded.dropGrants.get(options.dropGrantId);
      if (!grant) {
        this.auditFs(loaded, mode, requestPath, "PERMISSION_DENIED");
        throw apiError("PERMISSION_DENIED", "dropped-file grant is missing or expired");
      }
      if (!isAbsolute(requestPath) || resolve(requestPath) !== grant.requestPath) {
        this.auditFs(loaded, mode, requestPath, "PERMISSION_DENIED");
        throw apiError("PERMISSION_DENIED", "path does not match the dropped-file grant");
      }
      let full = grant.fullPath;
      try {
        full = realpathSync(full);
      } catch {
        this.auditFs(loaded, mode, requestPath, "NOT_FOUND");
        throw apiError("NOT_FOUND", `path not found: ${requestPath}`);
      }
      let requestedFull: string;
      try {
        requestedFull = realpathSync(requestPath);
      } catch {
        this.auditFs(loaded, mode, requestPath, "NOT_FOUND");
        throw apiError("NOT_FOUND", `path not found: ${requestPath}`);
      }
      if (full !== grant.fullPath || requestedFull !== grant.fullPath || !statSync(full).isFile()) {
        this.auditFs(loaded, mode, requestPath, "PERMISSION_DENIED");
        throw apiError("PERMISSION_DENIED", "dropped file was replaced");
      }
      if (this.isProtectedPath(full) || isDeniedFsPath(normalizeFsPath(full))) {
        this.auditFs(loaded, mode, requestPath, "PERMISSION_DENIED");
        throw apiError("PERMISSION_DENIED", "dropped path is reserved by the app");
      }
      return { full, rel: `<dropped>/${basename(full)}`, root: dirname(full) };
    }
    const rule: PluginFsRule = loaded.fsPolicy[mode] ?? { root: "workspace", scope: [] };
    const root = this.fsRoot(loaded, rule);
    assertLocalPluginRoot(root);
    if (!root) {
      throw apiError(
        "NOT_FOUND",
        rule.root === "userSelected"
          ? "no directory has been chosen; call fs.requestDirectory first"
          : "No workspace is open",
      );
    }

    const full = options.create
      ? await resolveRealPathForCreateWithinRoot(root, requestPath)
      : await resolveRealPathWithinRoot(root, requestPath);
    if (!full) {
      // A path that simply is not there gets said so. Only a path that exists
      // and resolves outside the root is an escape, and telling a plugin author
      // with a typo that they tried to escape the workspace is a lie that costs
      // them an afternoon.
      const lexical = !options.create && resolveWithinRoot(root, requestPath);
      const missing = Boolean(lexical) && !existsSync(lexical as string);
      const code = missing ? "NOT_FOUND" : "INVALID_ARGUMENT";
      this.auditFs(loaded, mode, requestPath, code);
      throw apiError(
        code,
        missing
          ? `path not found: ${requestPath}`
          : `path escapes the plugin's root: ${requestPath}`,
      );
    }
    // Both sides have to be resolved through links or the relative path comes
    // out as an escape whenever the root itself sits behind one, which is the
    // normal shape of a temp directory on macOS.
    const rootReal = realpathOrSelf(root);
    const rel = normalizeFsPath(relative(rootReal, full));

    if (this.isProtectedPath(full)) {
      this.auditFs(loaded, mode, requestPath, "PERMISSION_DENIED");
      throw apiError("PERMISSION_DENIED", "path is reserved by the app");
    }
    if (isDeniedFsPath(rel)) {
      this.auditFs(loaded, mode, requestPath, "PERMISSION_DENIED");
      throw apiError(
        "PERMISSION_DENIED",
        `credentials and repository internals are never readable by plugins: ${rel}`,
      );
    }

    // A directory the user pointed at is the grant; there is nothing narrower
    // to declare, so no scope is required inside it.
    if (rule.root === "userSelected") return { full, rel, root: rootReal };
    if (isFsPathInScope(rel, rule.scope)) return { full, rel, root: rootReal };
    if (mode === "delete" && rule.own && this.ownsWrite(loaded, full)) {
      return { full, rel, root: rootReal };
    }

    await this.requestFsConsent(loaded, mode, rel, full, "scope");
    return { full, rel, root: rootReal };
  }

  /**
   * Resolve a request that names a file in another folder of the open project
   * (ADR 0249, ADR 0263, ADR 0264). A view browsing a sibling folder can only
   * address that folder's entries absolutely, and the two host-mediated actions
   * it offers for them (fs.openDefault, fs.openInBrowser, fs.reveal) are the only requests that
   * arrive that way. The widening is narrow: only for a plugin whose declared
   * root is the workspace, only for an absolute path already inside one of the
   * project's registered folder roots (resolved through links, so a symlink
   * cannot carry it out of the folder that contains it), with the declared scope
   * matched against the path relative to the folder that answered, and with the
   * same protected-path and credential guards every other request passes. No
   * file content travels back through this route: it asks the OS to show a file
   * the user right-clicked. Null means it is not such a request, and the caller
   * falls back to the ordinary rooted resolution and its refusal.
   */
  private async resolveRegisteredFolderRequest(
    loaded: LoadedPlugin,
    requestPath: string,
  ): Promise<{ full: string; rel: string; root: string } | null> {
    assertLocalPluginRoot(this.fsRoot(loaded, loaded.fsPolicy.read ?? { root: "workspace", scope: [] }));
    if (!isAbsolute(String(requestPath ?? ""))) return null;
    const rule: PluginFsRule = loaded.fsPolicy.read ?? { root: "workspace", scope: [] };
    if (rule.root !== "workspace") return null;
    const roots = (pluginWorkspaceForCall(this.services, this.inFlightTool(loaded.manifest.id)?.sessionId.trim() || undefined)?.roots ?? [])
      .map((entry) => entry?.path)
      .filter((path): path is string => Boolean(path));
    if (roots.length === 0) return null;
    this.assertPermission(loaded, "fs.read");

    const wanted = resolve(String(requestPath));
    const matches: Array<{ full: string; rel: string; root: string }> = [];
    for (const candidate of roots) {
      const base = resolve(candidate);
      const lexical = relative(base, wanted);
      if (!lexical || lexical.startsWith("..") || isAbsolute(lexical)) continue;
      const resolved = await resolveRealPathWithinRoot(base, lexical);
      if (!resolved) continue;
      const rootReal = realpathOrSelf(base);
      matches.push({
        full: resolved,
        rel: normalizeFsPath(relative(rootReal, resolved)),
        root: rootReal,
      });
    }
    if (matches.length === 0) return null;
    // Folders may be nested in one another; the innermost is the one the user is
    // actually looking at.
    const hit = matches.reduce((best, current) => (current.rel.length < best.rel.length ? current : best));
    if (this.isProtectedPath(hit.full) || isDeniedFsPath(hit.rel)) {
      this.auditFs(loaded, "read", requestPath, "PERMISSION_DENIED");
      throw apiError(
        "PERMISSION_DENIED",
        `credentials and repository internals are never readable by plugins: ${hit.rel}`,
      );
    }
    if (!isFsPathInScope(hit.rel, rule.scope)) {
      this.auditFs(loaded, "read", requestPath, "PERMISSION_DENIED");
      throw apiError("PERMISSION_DENIED", `outside manifest.fs.read.scope: ${hit.rel}`);
    }
    return hit;
  }

  /**
   * Whether the path lies under something the host keeps for itself. Both
   * sides are resolved through links, or a barrier reached the other way
   * around simply would not match.
   */
  private isProtectedPath(full: string): boolean {
    for (const guarded of this.services.protectedPaths?.() ?? []) {
      const barrier = realpathOrSelf(guarded);
      if (full === barrier || full.startsWith(barrier + sep)) return true;
    }
    return false;
  }

  /**
   * Ask the user, and remember the answer for the containing directory when
   * they say so. Without a consent service the access is simply refused: a
   * host that cannot ask must not assume yes.
   */
  private async requestFsConsent(
    loaded: LoadedPlugin,
    mode: PluginFsMode,
    rel: string,
    full: string,
    reason: "scope" | "rate",
  ): Promise<void> {
    const pluginId = loaded.manifest.id;
    const key = `${mode}:${reason === "rate" ? "*" : dirname(full)}`;
    if (this.fsConsent.get(pluginId)?.has(key)) return;
    const ask = this.services.confirmFsAccess;
    if (!ask) {
      this.auditFs(loaded, mode, rel, "PERMISSION_DENIED");
      throw apiError("PERMISSION_DENIED", `outside manifest.fs.${mode}.scope: ${rel}`);
    }
    const answer = await ask({
      pluginId,
      pluginName: loaded.manifest.name,
      mode,
      path: rel,
      fullPath: full,
      reason,
    });
    if (answer === "deny") {
      this.auditFs(loaded, mode, rel, "PERMISSION_DENIED");
      throw apiError("PERMISSION_DENIED", `the user refused ${mode} on ${rel}`);
    }
    if (answer === "session") {
      const grants = this.fsConsent.get(pluginId) ?? new Set<string>();
      grants.add(key);
      this.fsConsent.set(pluginId, grants);
    }
    this.services.audit?.({
      pluginId,
      api: `fs.${mode}`,
      ok: true,
      ts: Date.now(),
      path: rel,
      data: { consent: answer, reason },
    });
  }

  private auditFs(
    loaded: LoadedPlugin,
    mode: PluginFsMode,
    path: string,
    errorCode: string,
  ): void {
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api: `fs.${mode}`,
      ok: false,
      errorCode,
      ts: Date.now(),
      path,
    });
  }

  /** Absolute path of one plugin's write ledger. */
  private ledgerPath(loaded: LoadedPlugin): string {
    return join(this.pluginDataDir(loaded.manifest.id), WRITE_LEDGER_FILE);
  }

  /**
   * Paths this plugin wrote, mapped to the mtime it left behind. Kept on disk
   * so `fs.delete.own` survives a restart, and host-owned so the plugin API
   * cannot reach it. (A plugin process can still touch the file directly --
   * that is the same advisory limit every permission has until the plugin
   * runtime itself is sandboxed, and it grants nothing `node:fs` would not.)
   */
  private readLedger(loaded: LoadedPlugin): Record<string, number> {
    const cached = this.writeLedgers.get(loaded.manifest.id);
    if (cached) return cached;
    let ledger: Record<string, number> = {};
    try {
      const raw = JSON.parse(readFileSync(this.ledgerPath(loaded), "utf8")) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [path, mtime] of Object.entries(raw as Record<string, unknown>)) {
          if (typeof mtime === "number") ledger[path] = mtime;
        }
      }
    } catch {
      ledger = {};
    }
    this.writeLedgers.set(loaded.manifest.id, ledger);
    return ledger;
  }

  /** Record a write so the plugin can clean up after itself later. */
  private recordWrite(loaded: LoadedPlugin, full: string): void {
    const ledger = this.readLedger(loaded);
    let mtime = Date.now();
    try {
      mtime = statSync(full).mtimeMs;
    } catch {
      // Keep the wall clock; the ownership check tolerates a coarse value.
    }
    ledger[full] = mtime;
    const keys = Object.keys(ledger);
    if (keys.length > MAX_WRITE_LEDGER_ENTRIES) {
      for (const stale of keys.slice(0, keys.length - MAX_WRITE_LEDGER_ENTRIES)) {
        delete ledger[stale];
      }
    }
    try {
      const dir = this.pluginDataDir(loaded.manifest.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(this.ledgerPath(loaded), JSON.stringify(ledger), "utf8");
    } catch {
      // A ledger we cannot persist only costs the plugin its own-delete
      // shortcut on the next run; it never widens anything.
    }
  }

  /**
   * Whether the plugin wrote this exact file and nobody has touched it since.
   * A newer mtime means the user edited it, which makes it the user's file
   * again and sends the delete to a prompt.
   */
  private ownsWrite(loaded: LoadedPlugin, full: string): boolean {
    const recorded = this.readLedger(loaded)[full];
    if (recorded === undefined) return false;
    try {
      // One second of slack: some filesystems round mtime down.
      return statSync(full).mtimeMs <= recorded + 1000;
    } catch {
      return false;
    }
  }

  /** Rolling delete window per plugin, mirroring the bus publish brake. */
  private deleteRateExceeded(loaded: LoadedPlugin): boolean {
    const now = Date.now();
    loaded.deletes = loaded.deletes.filter((at) => now - at < DELETE_RATE_WINDOW_MS);
    loaded.deletes.push(now);
    return loaded.deletes.length > MAX_DELETES_PER_WINDOW;
  }

  /** Host-side implementation of the allowlisted APIs; shared with panel bridge. */
  /**
   * The audio surface fails closed. The permission gate runs first, so an
   * ungranted plugin gets the same `PERMISSION_DENIED` as any other API, and a
   * granted one gets an audited `UNSUPPORTED` instead of a silent success or an
   * uncoded crash. Nothing here touches a device.
   */
  private refuseAudio(loaded: LoadedPlugin, api: string): never {
    this.assertPermission(
      loaded,
      AUDIO_PLAYBACK_APIS.has(api) ? "audio.playback.background" : "audio.capture.background",
    );
    this.services.audit?.({
      pluginId: loaded.manifest.id,
      api,
      ok: false,
      errorCode: "UNSUPPORTED",
      ts: Date.now(),
    });
    throw apiError("UNSUPPORTED", `host api not available: ${api}`);
  }

  private hostApi(loaded: LoadedPlugin, browserContext?: { sessionId: string; tabId: string }) {
    const pluginId = loaded.manifest.id;
    const pluginPath = loaded.path;

    const dataPath = () => {
      const dir = this.pluginDataDir(pluginId);
      mkdirSync(dir, { recursive: true });
      return dir;
    };

    return {
      app: {
        getVersion: async () => this.services.getAppVersion?.() ?? "0.2.1",
        getLocale: async () => this.services.getLocale?.() ?? "en",
        getCapabilities: async () => ({
          sessionUserMessagePersisted: loaded.permissions.has("session.observe"),
          composerSuggestionCandidates: true,
          composerSessionSuggestions: true,
          sessionOpenActivatesWindow: true,
        }),
        getAppearance: async () =>
          this.services.getAppearance?.() ?? {
            theme: "system",
            base: "system",
            locale: this.services.getLocale?.() ?? "en",
            pluginTheme: null,
            // The host always fills `fontScale`; this fallback serves a services
            // object that predates the field, so plugin math keeps a sane 1×.
            fontScale: DEFAULT_FONT_SCALE,
          },
        setTheme: async (themeId: string) => {
          this.assertPermission(loaded, "ui.theme");
          const raw = String(themeId ?? "").trim();
          const isBuiltin =
            raw === "system" || raw === "light" || raw === "dark";
          if (!isBuiltin && !this.themes.has(raw)) {
            throw apiError("INVALID_ARGUMENT", `unknown theme id: ${raw || "(empty)"}`);
          }
          if (!this.services.setThemePreference) {
            throw apiError("UNSUPPORTED", "host api not available: app.setTheme");
          }
          await this.services.setThemePreference(raw);
          this.services.audit?.({
            pluginId,
            api: "app.setTheme",
            ok: true,
            theme: raw,
            ts: Date.now(),
          });
        },
      },
      themes: {
        upsert: async (input: {
          id: string;
          label: string;
          base: "light" | "dark";
          css: string;
        }) => {
          this.assertPermission(loaded, "ui.theme");
          const themeId = String(input?.id ?? "").trim();
          if (!THEME_LOCAL_ID_PATTERN.test(themeId)) {
            throw apiError(
              "INVALID_ARGUMENT",
              `theme id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}: ${themeId}`,
            );
          }
          const base = input?.base === "light" ? "light" : "dark";
          const label = String(input?.label ?? "").trim() || themeId;
          const rawCss = String(input?.css ?? "");
          const sanitized = sanitizeThemeCss(rawCss, THEME_CSS_MAX_BYTES, (target) =>
            this.externalThemeAsset(loaded, target),
          );
          if (!sanitized.ok) {
            throw apiError("INVALID_ARGUMENT", sanitized.error);
          }
          const id = pluginThemeId(pluginId, themeId);
          const previous = this.themes.get(id);
          this.themes.set(id, {
            id,
            pluginId,
            themeId,
            label,
            base,
            css: sanitized.css,
            ...(previous?.windowBackground ? { windowBackground: previous.windowBackground } : {}),
            ...(previous?.windowCornerRadius !== undefined
              ? { windowCornerRadius: previous.windowCornerRadius }
              : {}),
          });
          this.services.onPluginThemesChanged?.(pluginId);
          this.services.audit?.({
            pluginId,
            api: "themes.upsert",
            ok: true,
            themeId,
            ts: Date.now(),
          });
        },
        remove: async (themeId: string) => {
          this.assertPermission(loaded, "ui.theme");
          const local = String(themeId ?? "").trim();
          const id = local.startsWith("plugin:") ? local : pluginThemeId(pluginId, local);
          const existing = this.themes.get(id);
          if (!existing || existing.pluginId !== pluginId) {
            throw apiError("NOT_FOUND", `theme not found: ${local}`);
          }
          this.themes.delete(id);
          this.services.onPluginThemesChanged?.(pluginId);
          this.services.audit?.({
            pluginId,
            api: "themes.remove",
            ok: true,
            themeId: existing.themeId,
            ts: Date.now(),
          });
        },
        list: async () => {
          this.assertPermission(loaded, "ui.theme");
          return this.getThemes()
            .filter((theme) => theme.pluginId === pluginId)
            .map((theme) => ({
              id: theme.id,
              themeId: theme.themeId,
              label: theme.label,
              base: theme.base,
            }));
        },
        setVariables: async (themeId: string, values: Record<string, number | string>) => {
          this.assertPermission(loaded, "ui.theme");
          const localThemeId = String(themeId ?? "").replace(`plugin:${pluginId}:`, "");
          const contribution = (loaded.manifest.contributes?.themes ?? []).find(
            (theme) => theme.id === localThemeId,
          );
          if (!contribution) throw apiError("NOT_FOUND", `theme not found: ${themeId}`);
          const declarations = contribution.variables ?? [];
          if (!declarations.length) throw apiError("INVALID_ARGUMENT", "theme declares no runtime variables");
          let patch: Record<string, number | string>;
          try {
            patch = validatePluginThemeVariables(declarations, values);
          } catch (error) {
            throw apiError("INVALID_ARGUMENT", error instanceof Error ? error.message : "invalid theme variables");
          }
          const id = pluginThemeId(pluginId, localThemeId);
          // Read the raw private record here. `plugin.getSettings()` intentionally
          // removes host-reserved state before exposing it to plugin code.
          const settingsFile = join(this.pluginDataDir(pluginId), "settings.json");
          let current: Record<string, unknown> = {};
          try {
            if (existsSync(settingsFile)) current = JSON.parse(readFileSync(settingsFile, "utf8"));
          } catch {
            current = {};
          }
          const existing = current[THEME_VARIABLES_SETTINGS_KEY];
          const stored = existing && typeof existing === "object" && !Array.isArray(existing) ? existing as Record<string, unknown> : {};
          const previous = stored[id] && typeof stored[id] === "object" && !Array.isArray(stored[id]) ? stored[id] as Record<string, unknown> : {};
          const next = {
            ...current,
            [THEME_VARIABLES_SETTINGS_KEY]: { ...stored, [id]: { ...previous, ...patch } },
          };
          const dir = this.pluginDataDir(pluginId);
          mkdirSync(dir, { recursive: true });
          writeFileSync(settingsFile, JSON.stringify(next, null, 2), "utf8");
          const registered = this.themes.get(id);
          if (registered) {
            registered.variablesCss = this.themeVariablesCss(loaded, id, declarations);
            this.services.onPluginThemesChanged?.(pluginId);
          }
          this.services.audit?.({ pluginId, api: "themes.setVariables", ok: true, themeId: localThemeId, ts: Date.now() });
        },
      },
      plugin: {
        getId: () => pluginId,
        getManifest: () => loaded.manifest,
        getSettings: async () => {
          const defaults: Record<string, unknown> = {};
          for (const s of loaded.manifest.contributes?.settings ?? []) {
            defaults[s.key] = s.default;
          }
          const file = join(dataPath(), "settings.json");
          if (!existsSync(file)) return defaults;
          try {
            const stored = JSON.parse(readFileSync(file, "utf8"));
            if (stored && typeof stored === "object") delete stored[THEME_VARIABLES_SETTINGS_KEY];
            return { ...defaults, ...stored };
          } catch {
            return defaults;
          }
        },
        setSettings: async (partial: Record<string, unknown>) => {
          const current = await this.hostApi(loaded).plugin.getSettings();
          const next = { ...current, ...partial };
          writeFileSync(join(dataPath(), "settings.json"), JSON.stringify(next, null, 2), "utf8");
          if (JSON.stringify(current) !== JSON.stringify(next)) this.services.onPluginSettingsChanged?.(pluginId);
        },
        getDataPath: async () => dataPath(),
      },
      ui: {
        openPanel: async (options?: { title?: string }) => {
          this.assertPermission(loaded, "ui.panel");
          const panel = loaded.manifest.ui?.panel;
          if (!panel) throw apiError("NOT_FOUND", "plugin does not declare ui.panel");
          const htmlPath = resolveInsidePlugin(pluginPath, panel);
          if (!htmlPath) {
            throw apiError("INVALID_PARAMS", `panel html must stay inside the plugin: ${panel}`);
          }
          if (!existsSync(htmlPath)) {
            throw apiError("NOT_FOUND", `panel html missing: ${panel}`);
          }
          await this.services.openPanel({
            pluginId,
            title:
              options?.title ||
              resolvePluginLocalizedString(
                loaded.manifest.ui?.title,
                this.services.getLocale?.(),
                loaded.manifest.name,
              ),
            shape: loaded.manifest.ui?.shape,
            alwaysOnTop: loaded.manifest.ui?.alwaysOnTop,
            resizable: loaded.manifest.ui?.resizable,
            width: loaded.manifest.ui?.width ?? 480,
            height: loaded.manifest.ui?.height ?? 360,
            htmlPath,
            netDomains: this.netDomains(loaded),
            netAnyHost: loaded.permissions.has("net.anyHost"),
            allowMicrophone: loaded.permissions.has("ui.microphone"),
            ...(loaded.development ? { development: true } : {}),
          });
          this.services.audit?.({
            pluginId,
            api: "ui.openPanel",
            ok: true,
            ts: Date.now(),
          });
        },
        closePanel: async () => {
          await this.services.closePanel(pluginId);
        },
        showToast: async (message: string, level?: "info" | "warn" | "error") => {
          this.services.showToast(message, level);
        },
        notify: async (input: { title: string; body?: string }) => {
          this.assertPermission(loaded, "notify");
          this.services.notify(input);
        },
        getNotificationPermission: async () => {
          this.assertPermission(loaded, "notify");
          return this.services.getNotificationPermission();
        },
        requestNotificationPermission: async () => {
          this.assertPermission(loaded, "notify");
          return this.services.requestNotificationPermission();
        },
        showNativeNotification: async (input: PluginNativeNotificationInput) => {
          this.assertPermission(loaded, "notify");
          return this.services.showNativeNotification(input);
        },
        /** Show one of this plugin's own views: a work panel tab or its sidebar page. */
        revealView: async (input?: PluginRevealViewInput) =>
          this.revealPluginView(loaded, input),
      },
      composer: {
        /**
         * One dismissible line in the placeholder layer of the composer the
         * user is looking at (`composer.suggest`, ADR 0333).
         */
        suggest: async (input?: PluginComposerSuggestInput) => this.suggestComposer(loaded, input),
        clearSuggestion: async (input?: PluginComposerClearSuggestionInput) =>
          this.clearComposerSuggestion(loaded, input),
        getSuggestionTarget: async (input: unknown) => {
          this.assertPermission(loaded, "composer.suggest");
          if (!this.services.getComposerSuggestionTarget) throw apiError("UNSUPPORTED", "host api not available: composer.getSuggestionTarget");
          return this.services.getComposerSuggestionTarget(pluginId, input);
        },
        suggestCandidates: async (input: unknown) => {
          this.assertPermission(loaded, "composer.suggest");
          if (!this.services.suggestComposerCandidates) throw apiError("UNSUPPORTED", "host api not available: composer.suggestCandidates");
          return this.services.suggestComposerCandidates(pluginId, input);
        },
      },
      workspace: {
        get: async () => {
          return pluginWorkspaceForCall(this.services, this.inFlightTool(pluginId)?.sessionId.trim() || undefined);
        },
      },
      projects: {
        list: async () => this.services.listProjects?.() ?? [],
      },
      desktop: {
        listOperations: async () => {
          this.assertPermission(loaded, "desktop.control");
          const controller = this.services.desktopControl;
          if (!controller) {
            throw apiError("UNSUPPORTED", "host api not available: desktop.listOperations");
          }
          const operations = controller.operations;
          this.services.audit?.({
            pluginId,
            api: "desktop.listOperations",
            ok: true,
            count: operations.length,
            ts: Date.now(),
          });
          return operations.map(({ id, description, risk }) => ({ id, description, risk }));
        },
        invoke: async (rawInput: unknown) => {
          this.assertPermission(loaded, "desktop.control");
          if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
            throw apiError("INVALID_PARAMS", "desktop.invoke input must be an object");
          }
          const input = rawInput as Record<string, unknown>;
          const operation = typeof input.operation === "string" ? input.operation : "";
          const args = input.args === undefined ? [] : input.args;
          if (!Array.isArray(args)) {
            throw apiError("INVALID_PARAMS", "desktop.invoke args must be an array");
          }
          if (!this.services.desktopControl) {
            throw apiError("UNSUPPORTED", "host api not available: desktop.invoke");
          }
          if (operation === "session/create") {
            const createInput = args[0];
            const inheritedParent =
              createInput && typeof createInput === "object" && !Array.isArray(createInput)
                ? (createInput as Record<string, unknown>).inheritPermissionFromSessionId
                : undefined;
            if (inheritedParent !== undefined && inheritedParent !== null) {
              const callerSessionId = this.inFlightTool(pluginId)?.sessionId?.trim();
              if (
                typeof inheritedParent !== "string" ||
                !callerSessionId ||
                inheritedParent.trim() !== callerSessionId
              ) {
                throw apiError(
                  "PERMISSION_DENIED",
                  "permission inheritance must name the current parent session",
                );
              }
            }
          }
          const operationInfo = this.services.desktopControl.operations.find(
            (candidate) => candidate.id === operation,
          );
          await this.assertDesktopSessionScope(pluginId, operation, args);
          // The controller's `confirm` flag is an acknowledgement by the
          // caller, not a decision by the user. A plugin can set it at will,
          // so a dangerous operation additionally needs the host's native
          // consent; a host without that service refuses outright.
          if (operationInfo?.risk === "dangerous") {
            if (input.confirm !== true) {
              throw apiError(
                "CONFIRMATION_REQUIRED",
                `confirm=true is required for ${operation}`,
              );
            }
            const consent = this.services.confirmDesktopControl;
            const remembered = this.desktopConsent.has(pluginId, operation);
            const answer: PluginDesktopConsentAnswer = remembered
              ? "session"
              : consent
                ? normalizeDesktopConsentAnswer(
                    await consent({
                      pluginId,
                      pluginName: resolvePluginLocalizedString(
                        loaded.manifest.name,
                        this.services.getLocale?.(),
                        pluginId,
                      ),
                      operation,
                      description: operationInfo.description,
                      args,
                      offerSession: canRememberDesktopConsent(operation),
                    }),
                    operation,
                  )
                : "deny";
            if (answer === "session") this.desktopConsent.grant(pluginId, operation);
            if (answer === "deny") {
              this.services.audit?.({
                pluginId,
                api: "desktop.invoke",
                operation,
                risk: operationInfo.risk,
                ok: false,
                errorCode: "PERMISSION_DENIED",
                ts: Date.now(),
              });
              throw apiError(
                "PERMISSION_DENIED",
                consent
                  ? `user declined ${operation}`
                  : `${operation} needs a user confirmation this host cannot show`,
              );
            }
          }
          try {
            const invocation = this.inFlightTool(pluginId);
            const userGesture =
              operation === "session/open" &&
              invocation === undefined &&
              this.userGestureContext.getStore() === true;
            const result = await this.services.desktopControl.invoke({
              operation,
              args,
              confirm: input.confirm === true,
              source: "plugin",
              ...(userGesture ? { userGesture: true } : {}),
              pluginContext: {
                pluginId,
                ...(invocation?.sessionId ? { sessionId: invocation.sessionId } : {}),
                ...(invocation?.turnId ? { turnId: invocation.turnId } : {}),
                ...(invocation ? { invocationId: invocation.id } : {}),
              },
              ...(invocation ? { signal: invocation.signal } : {}),
            } satisfies McpControlInvokeInput);
            const scopedResult = this.scopeDesktopSessionResult(pluginId, operation, result);
            this.services.audit?.({
              pluginId,
              api: "desktop.invoke",
              operation,
              risk: operationInfo?.risk,
              ok: true,
              ts: Date.now(),
            });
            return scopedResult;
          } catch (error) {
            this.services.audit?.({
              pluginId,
              api: "desktop.invoke",
              operation,
              risk: operationInfo?.risk,
              ok: false,
              errorCode: (error as { code?: unknown })?.code,
              ts: Date.now(),
            });
            throw error;
          }
        },
      },
      fs: {
        readText: async (pathFromRoot: string) => {
          const { full, rel } = await this.resolveFsRequest(
            loaded,
            "read",
            pathFromRoot,
          );
          const content = readFileSync(full, "utf8");
          this.services.audit?.({
            pluginId,
            api: "fs.readText",
            ok: true,
            ts: Date.now(),
            path: rel,
          });
          return content;
        },
        stat: async (pathFromRoot: string, grantId?: string) => {
          const { full, rel } = await this.resolveFsRequest(loaded, "read", pathFromRoot, {
            dropGrantId: grantId,
          });
          let info: ReturnType<typeof statSync>;
          try {
            info = statSync(full);
          } catch (error) {
            this.auditFs(loaded, "read", rel, "NOT_FOUND");
            throw apiError("NOT_FOUND", error instanceof Error ? error.message : String(error));
          }
          if (!info.isFile()) {
            this.auditFs(loaded, "read", rel, "INVALID_ARGUMENT");
            throw apiError("INVALID_ARGUMENT", "only files can be stated");
          }
          this.services.audit?.({
            pluginId,
            api: "fs.stat",
            ok: true,
            ts: Date.now(),
            path: rel,
          });
          return { size: info.size, mtimeMs: info.mtimeMs };
        },
        readRange: async (
          pathFromRoot: string,
          byteOffset: number,
          length: number,
          grantId?: string,
        ) => {
          const { full, rel } = await this.resolveFsRequest(loaded, "read", pathFromRoot, {
            dropGrantId: grantId,
          });
          if (
            !Number.isSafeInteger(byteOffset) ||
            byteOffset < 0 ||
            !Number.isSafeInteger(length) ||
            length < 0 ||
            length > MAX_FS_READ_RANGE_BYTES
          ) {
            this.auditFs(loaded, "read", rel, "INVALID_ARGUMENT");
            throw apiError(
              "INVALID_ARGUMENT",
              `byte range must be a non-negative offset and a length up to ${MAX_FS_READ_RANGE_BYTES} bytes`,
            );
          }
          const info = statSync(full);
          if (!info.isFile()) {
            this.auditFs(loaded, "read", rel, "INVALID_ARGUMENT");
            throw apiError("INVALID_ARGUMENT", "only files can be read by range");
          }
          const handle = await openFile(full, "r");
          try {
            const buffer = Buffer.alloc(length);
            const { bytesRead } = await handle.read(buffer, 0, length, byteOffset);
            this.services.audit?.({
              pluginId,
              api: "fs.readRange",
              ok: true,
              ts: Date.now(),
              path: rel,
              data: { byteOffset, length: bytesRead, totalSize: info.size },
            });
            return {
              bytes: Uint8Array.from(buffer.subarray(0, bytesRead)),
              totalSize: info.size,
            };
          } finally {
            await handle.close().catch(() => {});
          }
        },
        readPreview: async (pathFromRoot: string, options?: PluginFsReadOptions) => {
          const admitted = this.captureFileWorkspace(loaded, options);
          const remote = await this.remoteFsRead(loaded, "preview", pathFromRoot, admitted);
          if (remote && remote.kind !== "list") return remote;
          this.assertFileWorkspace(loaded, admitted);
          const { full, rel } = await this.resolveFsRequest(
            loaded,
            "read",
            pathFromRoot,
          );
          if (!statSync(full).isFile()) {
            this.services.audit?.({
              pluginId,
              api: "fs.readPreview",
              ok: false,
              errorCode: "INVALID_ARGUMENT",
              ts: Date.now(),
              path: rel,
            });
            throw apiError("INVALID_ARGUMENT", "only files can be previewed");
          }
          const preview = await previewFile(full, rel);
          this.assertFileWorkspace(loaded, admitted);
          this.services.audit?.({
            pluginId,
            api: "fs.readPreview",
            ok: true,
            ts: Date.now(),
            path: rel,
            data: { kind: preview.kind, size: preview.size },
          });
          return preview;
        },
        openDefault: async (pathFromRoot: string) => {
          const { full, rel } =
            (await this.resolveRegisteredFolderRequest(loaded, pathFromRoot)) ??
            (await this.resolveFsRequest(loaded, "read", pathFromRoot));
          if (!statSync(full).isFile()) {
            this.services.audit?.({
              pluginId,
              api: "fs.openDefault",
              ok: false,
              errorCode: "INVALID_ARGUMENT",
              ts: Date.now(),
              path: rel,
            });
            throw apiError("INVALID_ARGUMENT", "only files can be opened with the default app");
          }
          try {
            await this.services.openPath(full);
          } catch (error) {
            this.services.audit?.({
              pluginId,
              api: "fs.openDefault",
              ok: false,
              errorCode: "OPEN_FAILED",
              ts: Date.now(),
              path: rel,
            });
            throw apiError("OPEN_FAILED", error instanceof Error ? error.message : String(error));
          }
          this.services.audit?.({
            pluginId,
            api: "fs.openDefault",
            ok: true,
            ts: Date.now(),
            path: rel,
          });
        },
        openInBrowser: async (pathFromRoot: string) => {
          const { full, rel } =
            (await this.resolveRegisteredFolderRequest(loaded, pathFromRoot)) ??
            (await this.resolveFsRequest(loaded, "read", pathFromRoot));
          if (!statSync(full).isFile()) {
            this.services.audit?.({
              pluginId,
              api: "fs.openInBrowser",
              ok: false,
              errorCode: "INVALID_ARGUMENT",
              ts: Date.now(),
              path: rel,
            });
            throw apiError("INVALID_ARGUMENT", "only files can be opened in the Browser");
          }
          if (![".html", ".htm", ".xhtml"].includes(extname(full).toLowerCase())) {
            this.services.audit?.({
              pluginId,
              api: "fs.openInBrowser",
              ok: false,
              errorCode: "INVALID_ARGUMENT",
              ts: Date.now(),
              path: rel,
            });
            throw apiError("INVALID_ARGUMENT", "only HTML files can be opened in the Browser");
          }
          try {
            await this.services.openInBrowser?.(full);
          } catch (error) {
            const code = typeof error === "object" && error !== null && "code" in error
              ? String(error.code)
              : "OPEN_FAILED";
            this.services.audit?.({
              pluginId,
              api: "fs.openInBrowser",
              ok: false,
              errorCode: code,
              ts: Date.now(),
              path: rel,
            });
            throw apiError(code, error instanceof Error ? error.message : String(error));
          }
          this.services.audit?.({
            pluginId,
            api: "fs.openInBrowser",
            ok: true,
            ts: Date.now(),
            path: rel,
          });
        },
        reveal: async (pathFromRoot: string) => {
          const { full, rel } =
            (await this.resolveRegisteredFolderRequest(loaded, pathFromRoot)) ??
            (await this.resolveFsRequest(loaded, "read", pathFromRoot));
          if (!statSync(full).isFile()) {
            this.services.audit?.({
              pluginId,
              api: "fs.reveal",
              ok: false,
              errorCode: "INVALID_ARGUMENT",
              ts: Date.now(),
              path: rel,
            });
            throw apiError("INVALID_ARGUMENT", "only files can be revealed in the file manager");
          }
          if (!this.services.revealPath) {
            this.services.audit?.({
              pluginId,
              api: "fs.reveal",
              ok: false,
              errorCode: "UNSUPPORTED",
              ts: Date.now(),
              path: rel,
            });
            throw apiError("UNSUPPORTED", "revealPath service missing");
          }
          try {
            await this.services.revealPath(full);
          } catch (error) {
            this.services.audit?.({
              pluginId,
              api: "fs.reveal",
              ok: false,
              errorCode: "REVEAL_FAILED",
              ts: Date.now(),
              path: rel,
            });
            throw apiError("REVEAL_FAILED", error instanceof Error ? error.message : String(error));
          }
          this.services.audit?.({
            pluginId,
            api: "fs.reveal",
            ok: true,
            ts: Date.now(),
            path: rel,
          });
        },
        /**
         * One directory's entries, so a plugin can walk a tree lazily instead
         * of pulling a whole-repo glob it then has to reassemble.
         *
         * The guards match `fs.glob` exactly — declared read scope, protected
         * paths, denied names, skipped heavy directories — because a listing is
         * a read: what a plugin may not open, it may not learn the name of.
         */
        list: async (pathFromRoot: string, options?: PluginFsReadOptions) => {
          const admitted = this.captureFileWorkspace(loaded, options);
          const remote = await this.remoteFsRead(loaded, "list", pathFromRoot, admitted);
          if (remote?.kind === "list") return remote.entries;
          this.assertFileWorkspace(loaded, admitted);
          this.assertPermission(loaded, "fs.read");
          const rule = loaded.fsPolicy.read ?? { root: "workspace", scope: [] };
          const root = admitted.workspacePath;
          assertLocalPluginRoot(root);
          const rel = normalizeFsPath(String(pathFromRoot ?? ""));
          if (rel.split("/").includes("..")) {
            throw apiError("INVALID_ARGUMENT", "path must stay inside the root");
          }
          const base = realpathOrSelf(root);
          const dir = rel ? join(base, rel) : base;
          if (this.isProtectedPath(dir)) {
            throw apiError("PERMISSION_DENIED", "path is protected");
          }
          let names: string[] = [];
          try {
            names = readdirSync(dir);
          } catch {
            throw apiError("NOT_FOUND", `cannot list ${rel || "."}`);
          }
          const entries: Array<{
            name: string;
            path: string;
            isDirectory: boolean;
            size?: number;
            mtimeMs?: number;
          }> = [];
          for (const name of names.sort()) {
            if (entries.length >= PLUGIN_FS_LIST_MAX_ENTRIES) break;
            const childRel = rel ? `${rel}/${name}` : name;
            const full = join(dir, name);
            if (isDeniedFsPath(childRel)) continue;
            if (this.isProtectedPath(full)) continue;
            let st: ReturnType<typeof statSync>;
            try {
              st = statSync(full);
            } catch {
              continue;
            }
            if (st.isDirectory()) {
              if (GLOB_SKIP_DIRS.has(name)) continue;
              // A directory is offered whenever anything under it could be in
              // scope, so a narrow scope still yields a navigable tree.
              entries.push({ name, path: childRel, isDirectory: true });
              continue;
            }
            if (rule.root !== "userSelected" && !isFsPathInScope(childRel, rule.scope)) {
              continue;
            }
            entries.push({
              name,
              path: childRel,
              isDirectory: false,
              size: st.size,
              mtimeMs: st.mtimeMs,
            });
          }
          this.services.audit?.({
            pluginId,
            api: "fs.list",
            ok: true,
            ts: Date.now(),
            path: rel,
            data: { entries: entries.length },
          });
          return entries;
        },
        writeText: async (pathFromRoot: string, content: string) => {
          const { full, rel } = await this.resolveFsRequest(
            loaded,
            "write",
            pathFromRoot,
            { create: true },
          );
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, content, "utf8");
          // Recorded so `fs.delete` with `own` can clean up this file later
          // without asking: removing your own output surprises nobody.
          this.recordWrite(loaded, full);
          this.services.audit?.({
            pluginId,
            api: "fs.writeText",
            ok: true,
            ts: Date.now(),
            path: rel,
          });
        },
        glob: async (pattern: string) => {
          this.assertPermission(loaded, "fs.read");
          const readPolicy = loaded.fsPolicy.read;
          const rule = readPolicy ?? { root: "workspace", scope: [] };
          const invocation = this.inFlightTool(pluginId);
          const root = this.fsRoot(loaded, rule);
          assertLocalPluginRoot(root);
          if (!root) throw apiError("NOT_FOUND", "No workspace is open");
          const ensureCurrent = () => {
            if (loaded.disposing || this.loaded.get(pluginId) !== loaded) {
              throw apiError("PLUGIN_UNLOADED", "The plugin was unloaded during the file request");
            }
            this.assertPermission(loaded, "fs.read");
            if (this.inFlightTool(pluginId) !== invocation || loaded.fsPolicy.read !== readPolicy || this.fsRoot(loaded, rule) !== root) {
              throw apiError("WORKSPACE_CHANGED", "The file view's workspace has changed");
            }
          };
          const result = await walkWorkspaceGlob({
            root: realpathOrSelf(root),
            pattern,
            maxMatches: MAX_GLOB_MATCHES,
            skipDirs: GLOB_SKIP_DIRS,
            scope: rule.scope,
            userSelectedRoot: rule.root === "userSelected",
            isProtectedPath: (full) => this.isProtectedPath(full),
            ensureCurrent,
          });
          this.services.audit?.({
            pluginId,
            api: "fs.glob",
            ok: true,
            ts: Date.now(),
            data: {
              pattern,
              matches: result.matches.length,
              durationMs: result.durationMs,
              directories: result.directories,
              entries: result.entries,
              skippedDirs: result.skippedDirs,
              truncated: result.truncated,
            },
          });
          return result.matches;
        },
        remove: async (pathFromRoot: string) => {
          const { full, rel, root } = await this.resolveFsRequest(
            loaded,
            "delete",
            pathFromRoot,
          );
          if (full === resolve(root)) {
            throw apiError("INVALID_ARGUMENT", "cannot remove the root itself");
          }
          if (!existsSync(full)) {
            throw apiError("NOT_FOUND", `path not found: ${pathFromRoot}`);
          }
          // Scope answers "may this file go"; the brake answers "this many, this
          // fast?", which is the only thing that separates a cleanup from a wipe.
          if (this.deleteRateExceeded(loaded)) {
            await this.requestFsConsent(loaded, "delete", rel, full, "rate");
            loaded.deletes = [];
          }
          // Never recurse: removing a file or an empty directory is in scope,
          // but a non-empty directory has to fail closed.
          if (this.services.trashItem) {
            // The OS trash is the undo. Nothing of the user's is copied
            // anywhere, and a delete this gate got wrong stays recoverable.
            if (statSync(full).isDirectory() && readdirSync(full).length) {
              throw apiError("INVALID_ARGUMENT", "refusing to remove a non-empty directory");
            }
            await this.services.trashItem(full);
          } else {
            rmSync(full, { recursive: false, force: false });
          }
          this.services.audit?.({
            pluginId,
            api: "fs.remove",
            ok: true,
            ts: Date.now(),
            path: rel,
          });
        },
        requestDirectory: async () => {
          this.assertPermission(loaded, "fs.read");
          const picker = this.services.pickDirectory;
          if (!picker) throw apiError("UNSUPPORTED", "no directory picker is available");
          const picked = await picker({ pluginId, pluginName: loaded.manifest.name });
          if (!picked) {
            this.services.audit?.({
              pluginId,
              api: "fs.requestDirectory",
              ok: false,
              errorCode: "CANCELLED",
              ts: Date.now(),
            });
            return null;
          }
          // Replaces any earlier pick: one root at a time keeps what the plugin
          // can reach the same thing the user last pointed at.
          loaded.userRoot = resolve(picked);
          this.services.audit?.({
            pluginId,
            api: "fs.requestDirectory",
            ok: true,
            ts: Date.now(),
            path: loaded.userRoot,
          });
          return { path: loaded.userRoot, name: basename(loaded.userRoot) };
        },
      },
      clipboard: {
        readText: async () => {
          this.assertPermission(loaded, "clipboard.read");
          const text = await this.services.readClipboard();
          this.services.audit?.({
            pluginId,
            api: "clipboard.readText",
            ok: true,
            ts: Date.now(),
          });
          return text;
        },
        writeText: async (text: string) => {
          this.assertPermission(loaded, "clipboard.write");
          await this.services.writeClipboard(text);
          this.services.audit?.({
            pluginId,
            api: "clipboard.writeText",
            ok: true,
            ts: Date.now(),
          });
        },
        getHistory: async () => {
          this.assertPermission(loaded, "clipboard.read");
          try {
            const history = await this.services.readClipboardHistory();
            this.services.audit?.({
              pluginId,
              api: "clipboard.getHistory",
              ok: true,
              entryCount: history.length,
              ts: Date.now(),
            });
            return history;
          } catch (error) {
            this.services.audit?.({
              pluginId,
              api: "clipboard.getHistory",
              ok: false,
              errorCode: (error as PluginApiError).code ?? "INTERNAL",
              ts: Date.now(),
            });
            throw error;
          }
        },
      },
      shell: {
        openExternal: async (url: string) => {
          this.assertPermission(loaded, "shell.openExternal");
          const allowed = parseAllowedExternalUrl(url);
          if (!allowed) {
            throw apiError("INVALID_ARGUMENT", "only http(s)/mailto URLs allowed");
          }
          await this.services.openExternal(allowed);
          this.services.audit?.({
            pluginId,
            api: "shell.openExternal",
            ok: true,
            ts: Date.now(),
            url,
          });
        },
      },
      /**
       * Background audio is declared, gated, and not implemented: the host has
       * no device backend yet, so every call runs the permission gate and then
       * answers with a coded `UNSUPPORTED`. That is the contract a plugin can
       * branch on — without it a call would fail as a bare `TypeError` with no
       * `code` at all, and nothing would reach the audit log.
       */
      audio: {
        getInputDevices: async () => this.refuseAudio(loaded, "audio.getInputDevices"),
        openInput: async () => this.refuseAudio(loaded, "audio.openInput"),
        closeInput: async () => this.refuseAudio(loaded, "audio.closeInput"),
        getCaptureState: async () => this.refuseAudio(loaded, "audio.getCaptureState"),
        onInputFrame: async () => this.refuseAudio(loaded, "audio.onInputFrame"),
        offInputFrame: async () => this.refuseAudio(loaded, "audio.offInputFrame"),
        openOutput: async () => this.refuseAudio(loaded, "audio.openOutput"),
        writeOutput: async () => this.refuseAudio(loaded, "audio.writeOutput"),
        stopOutput: async () => this.refuseAudio(loaded, "audio.stopOutput"),
        closeOutput: async () => this.refuseAudio(loaded, "audio.closeOutput"),
      },
      net: {
        getCapabilities: async () => ({ fetchRedirectModes: ["follow", "error", "manual"], binaryResponseBody: true, maxResponseBodyBytes: MAX_PLUGIN_BINARY_RESPONSE_BYTES }),
        fetch: async (input: {
          url: string;
          method?: string;
          headers?: Record<string, string>;
          body?: string;
          timeoutMs?: number;
          responseType?: "text" | "base64";
          maxResponseBytes?: number;
          redirect?: unknown;
        }) => {
          this.assertPermission(loaded, "net.fetch");
          const redirect = parseFetchRedirect(input.redirect);
          try {
            const { url, result } = await pluginNetFetch(
              { ...input, redirect },
              (url) => this.assertEgress(loaded, url, "net.fetch"),
              this.services.fetch,
            );
            this.services.audit?.(netFetchAuditEntry(pluginId, url, result.status, result.headers));
            return result;
          } catch (error) {
            if (error instanceof Error && "code" in error && error.code === "REDIRECT_DISALLOWED") {
              this.services.audit?.({ pluginId, api: "net.fetch", ok: false,
                errorCode: error.code, ts: Date.now() });
            }
            throw error;
          }
        },
      },
      bus: {
        publish: async (topic: string, payload?: unknown) => this.busPublish(loaded, topic, payload),
        subscribe: async (pattern: string) => this.busSubscribe(loaded, pattern),
        unsubscribe: async (subscriptionId: string) =>
          this.busUnsubscribe(loaded, subscriptionId),
      },
      browser: {
        reveal: async () => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          await this.services.browser.reveal(this.browserSessionId(pluginId));
          this.services.audit?.({
            pluginId,
            api: "browser.reveal",
            ok: true,
            ts: Date.now(),
          });
        },
        navigate: async (input: { url?: string; path?: string } = {}) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const result = await this.services.browser.navigate(
            input,
            browserContext?.sessionId ?? this.browserSessionId(pluginId),
            browserContext?.tabId,
          );
          this.services.audit?.({
            pluginId,
            api: "browser.navigate",
            ok: true,
            ts: Date.now(),
          });
          return result;
        },
        action: (input: BrowserAction | { action?: string }) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const action = typeof input === "string" ? input : input?.action;
          if (isBrowserAction(action)) {
            this.services.browser.action(action, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
          }
        },
        setBounds: (hole: unknown) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          return this.services.browser.setBounds(pluginId, hole);
        },
        setVisible: (input: boolean | { visible?: boolean }) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const visible = typeof input === "boolean" ? input : input?.visible === true;
          this.services.browser.setVisible(pluginId, visible);
        },
        getState: () => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          return this.services.browser.getState(this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        },
        openExternal: () => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          this.services.browser.openExternal(this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
          this.services.audit?.({
            pluginId,
            api: "browser.openExternal",
            ok: true,
            ts: Date.now(),
          });
        },
        snapshot: async () => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          return this.services.browser.snapshot(this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        },
        screenshot: async (input?: { fullPage?: boolean }) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          return this.services.browser.screenshot(
            input,
            this.browserSessionId(pluginId) ?? browserContext?.sessionId,
            browserContext?.tabId,
          );
        },
        click: async (input: string | { uid?: string }) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const uid = typeof input === "string" ? input : String(input?.uid ?? "");
          await this.services.browser.click(uid, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        },
        fill: async (
          input: string | { uid?: string; text?: string },
          textArg?: string,
        ) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const uid = typeof input === "string" ? input : String(input?.uid ?? "");
          const text = typeof input === "string" ? String(textArg ?? "") : String(input?.text ?? "");
          await this.services.browser.fill(uid, text, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        },
        evaluate: async (input: string | { expression?: string }) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const expression = typeof input === "string" ? input : String(input?.expression ?? "");
          this.services.audit?.({
            pluginId,
            api: "browser.evaluate",
            ok: true,
            ts: Date.now(),
          });
          return this.services.browser.evaluate(expression, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        },
        console: async (input?: number | { limit?: number }) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const limit = typeof input === "number" ? input : input?.limit;
          return this.services.browser.console(limit, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        },
        cdp: async (
          input: string | { method?: string; params?: unknown },
          paramsArg?: unknown,
        ) => {
          this.assertPermission(loaded, "browser.cdp");
          if (!this.services.browser) {
            throw apiError("UNAVAILABLE", "browser host missing");
          }
          const method = typeof input === "string" ? input : String(input?.method ?? "");
          const params = typeof input === "string" ? paramsArg : input?.params;
          this.services.audit?.({
            pluginId,
            api: "browser.cdp",
            ok: true,
            ts: Date.now(),
            method,
          });
          return this.services.browser.cdp(method, params, this.browserSessionId(pluginId) ?? browserContext?.sessionId, browserContext?.tabId);
        },
      },
    };
  }
}

/**
 * Which audio permission each declared method belongs to. Capture and playback
 * are separate grants, so a playback-only plugin must not be told that a
 * capture method exists.
 */
const AUDIO_PLAYBACK_APIS = new Set([
  "audio.openOutput",
  "audio.writeOutput",
  "audio.stopOutput",
  "audio.closeOutput",
]);
