import type { PluginComposerSuggestInput, PluginComposerSuggestResult, PluginComposerClearSuggestionInput, PluginComposerSuggestCandidatesInput, PluginComposerSuggestionTargetInput } from "./composer-suggestions.js";
export * from "./composer-suggestions.js";
export type * from "./session-artifacts.js";
import type { PluginActiveSession } from "./session-selection.js";
export type * from "./session-selection.js";
import { isValidBusTopic, isValidBusTopicPattern } from "./bus-topics.js";
import { validateContextCardDeclarations, type PluginContextCardContrib, type PluginContextCardHooks } from "./context-cards.js";
import type { PluginLocalizedString } from "./localized-string.js";
import { validateUiSlots, type PluginUiSlot, type PluginRendererActivation } from "./ui-slots.js";
export type { PluginUiSlot, PluginRendererActivation } from "./ui-slots.js";
export * from "./context-cards.js";
import { validateAgentContributions, type ContextStrategyContribution } from "./context-strategies.js";
export type * from "./context-strategies.js";
export { MAX_AGENT_EXTENSIONS_PER_PLUGIN } from "./context-strategies.js";
import { validateExpertContributions, type PluginExpertContrib } from "./experts.js";
export * from "./experts.js";
export * from "./localized-string.js";
import { parseFsPolicy, resolveFsAccess, PLUGIN_FS_MODES, type PluginFsPolicy } from "./fs-policy.js";
import { validateMcpServer } from "./mcp-config.js";
import { parseNetDomains, type PluginNetDomain } from "./net-policy.js";
import { isThemeAssetPath, normalizeThemeAssetPath, THEME_ASSET_EXTENSIONS } from "./theme-css.js";
import { validatePluginThemeVariableDeclaration, type PluginThemeVariableContrib } from "./theme-variables.js";

/** Host-mediated HTTP request; redirect defaults to the legacy follow policy. */
export type PluginNetFetchInput = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  /** Defaults to text. Base64 returns bounded binary response bytes. */
  responseType?: "text" | "base64";
  /** Required upper bound for base64 responses when supplied. */
  maxResponseBytes?: number;
  /** Defaults to follow. error refuses any 3xx; manual returns it unchanged. */
  redirect?: "follow" | "error" | "manual";
};

export type PluginNetFetchResult = {
  status: number;
  headers: Record<string, string>;
  bodyText: string;
  /** Present only when responseType is base64. */
  bodyBase64?: string;
  contentType?: string;
  byteLength?: number;
};

export type PluginNetCapabilities = {
  fetchRedirectModes: ("follow" | "error" | "manual")[];
  binaryResponseBody?: true;
  maxResponseBodyBytes?: number;
};

/**
 * Manifest id shape frozen by docs/spec/07-plugins/02-plugin-manifest-schema.md:
 * a lowercase dotted namespace such as `demo.hello` or `pi.browser`.
 */
export const PLUGIN_ID_PATTERN = /^[a-z0-9]+(\.[a-z0-9_-]+)+$/;

/** `author` may be a display string or a contact object (manifest schema §2). */
export type PluginManifestAuthor =
  | string
  | string
  | { name: string; email?: string; url?: string };

/**
 * One locale's display strings (`manifest.i18n`).
 *
 * `en` and `zh-CN` are the contract locales: the shell reads `zh-CN` for every
 * Chinese locale and English for everything else. Every field is optional, and
 * a partially translated block falls back per field, so a missing one keeps the
 * author's own `name` / `description` instead of blanking it out.
 */
export type PluginDisplayI18n = {
  name?: string;
  description?: string;
  safetyNotes?: string;
};

/** Locale id → display strings, as a plugin declares them in `manifest.i18n`. */
export type PluginI18nMap = Record<string, PluginDisplayI18n>;
export type PluginManifest = {
  schemaVersion: number;
  id: string;
  name: string;
  version: string;
  description?: string;
  /**
   * Display strings per locale. The flat `name`/`description` above stay the
   * author's own language and remain the fallback; the shell shows the entry
   * matching the app language and only reads these two contract locales.
   */
  i18n?: PluginI18nMap;
  author?: PluginManifestAuthor;
  homepage?: string;
  repository?: string;
  /**
   * Renderer entry (ES module path relative to the plugin root). Declaring it
   * requires the `renderer.extension` permission; the module loads into the
   * host renderer and registers UI slot components through `pi.slots`.
   */
  renderer?: string;
  /**
   * Outbound actions the renderer components may dispatch
   * (`PLUGIN_RENDERER_ACTIONS`). Declaring fewer is safe; an action outside
   * this list is refused with `PLUGIN_ACTION_UNDECLARED`. A word this host does
   * not implement still installs, so a manifest written for a newer host
   * loads, and is refused at dispatch with `PLUGIN_ACTION_UNKNOWN`. Requires
   * `renderer.extension`.
   */
  rendererActions?: string[];
  /**
   * Methods the plugin's `onRendererCall` answers for `plugin.call`.
   * Whitelist: an undeclared method is refused with `PLUGIN_CALL_NO_HANDLER`.
   * Requires `renderer.extension`.
   */
  rendererCallMethods?: string[];
  main: string;
  icon?: string;
  /**
   * First-registration default for bundled plugins. Omitted means enabled.
   * Marketplace and development installs still enable after the user grants
   * permissions.
   */
  enabledByDefault?: boolean;
  ui?: {
    panel?: string;
    width?: number;
    height?: number;
    title?: PluginLocalizedString | string;
    /**
     * Panel placement. `"panel"` (default) keeps the host-owned 46px titlebar
     * band and its three-control capsule. `"widget"` opens the same sandboxed
     * page as a transparent, frameless floating surface: no band, no capsule,
     * a drag map over the whole window, and a host context menu that closes,
     * minimizes, or pins it. A widget may be smaller than a panel — see
     * `PLUGIN_PANEL_MIN_SIZE` / `PLUGIN_PANEL_WIDGET_MIN_SIZE` in the host.
     */
    shape?: "panel" | "widget";
    /** Floating widget placement only: keep the surface above other windows. */
    alwaysOnTop?: boolean;
    /** Overrides the per-shape default: panels are resizable, widgets are not. */
    resizable?: boolean;
  };
  contributes?: {
    uiSlots?: PluginUiSlot[];
    rendererActivation?: PluginRendererActivation[];
    commands?: Array<{
      id: string;
      title: string;
      keywords?: string[];
      category?: string;
    }>;
    agentTools?: Array<{
      name: string;
      description: string;
      risk?: "low" | "medium" | "high";
      /**
       * Action names that may run in Plan or Goal mode. Omitted or empty
       * means the tool is hidden from the model in those modes (ADR 0211).
       * Only meaningful when the schema has an `action` enum and every
       * entry is a value of that enum; the host enforces the restriction
       * even if a plugin mis-declares, so misuse is caught at execute time.
       */
      planSafeActions?: readonly string[];
      schema?: unknown;
    }>;
    /** Relative skill paths, or entries that override the parsed metadata. */
    skills?: Array<string | PluginSkillContrib>;
    /**
     * ExtensionAPI modules (the pi CLI extension contract) that run inside the
     * agent process with the agent's own access. Requires the
     * `agent.extension` permission; each path is a `.ts` / `.js` file inside
     * the plugin directory (spec 07-plugins/16).
     */
    agentExtensions?: string[];
    contextStrategies?: ContextStrategyContribution[];
    /** Multi-version Session Experts contributed by this plugin. */
    experts?: PluginExpertContrib[];
    /**
     * Providers this plugin adds to Settings' provider list. Requires the
     * `provider.register` permission; each row is read-only for the user and
     * refreshed from this manifest on every load. API-key providers are also
     * offered in the Add Service chooser until the user stores a key. An
     * optional category groups those chooser entries; it is display metadata
     * and may be localized.
     */
    providers?: PluginProviderContrib[];
    settings?: PluginSettingContrib[];
    themes?: PluginThemeContrib[];
    /** A host-rendered, image-card theme selector in Settings → Extensions. */
    scenicThemes?: PluginScenicThemesContrib;
    /** Native window background for this plugin's themes (ADR 0248). */
    windowAppearance?: PluginWindowAppearanceContrib;
    mcpServers?: PluginMcpServerContrib[];
    services?: PluginServiceContrib[];
    bus?: PluginBusContrib;
    /** Surfaces the plugin docks inside the host's work panel. */
    views?: PluginViewContrib[];
    /** Host-rendered rows for the selected local session. Requires ui.contextCards. */
    contextCards?: PluginContextCardContrib[];
    /** External session namespaces this plugin may import and own. */
    sessionSources?: PluginSessionSourceContrib[];
    /**
     * System-wide accelerators this plugin may own (`keyboard.globalShortcut`).
     * Each entry maps one accelerator to one of the plugin's own commands; the
     * host registers, conflict-checks, and releases it with the plugin.
     */
    globalShortcuts?: PluginGlobalShortcutContrib[];
    /** User-invoked text actions beside the Composer controls. */
    composerTransforms?: PluginComposerTransformContrib[];
    /** Opt into the process-only `onModelContext` hook (`agent.modelContext`). */
    modelContext?: true;
    sessionContext?: true;
    /** Opt in to a native worker hierarchy; no session data is sent to the plugin. */
    sessionCollaborationSidebar?: true;
    /**
     * Launcher triggers: the plugin claims launcher input that matches its
     * pattern. Each `pattern` is matched against the *whole* trimmed launcher
     * input, so a character class never competes with a one-character query;
     * patterns that could backtrack catastrophically are refused at manifest
     * load. Requires the `ui.panel` permission, because a match opens this
     * plugin's panel.
     */
    launcherTriggers?: Array<{
      id: string;
      pattern: string;
      flags?: string;
      title?: string | { en: string; "zh-CN": string };
    }>;
  };
  permissions?: string[];
  /**
   * File scope. The `fs.read` / `fs.write` / `fs.delete` permissions say
   * whether the plugin may touch files; this says which ones. Anything outside
   * the declared scope falls to the user at call time, so an omitted block is
   * safe rather than broad.
   */
  fs?: PluginFsPolicy;
  /**
   * Egress allowlist. Every outbound path the host owns — the panel session,
   * `pi.net.fetch`, remote MCP endpoints — is confined to these hostnames.
   * Omitted or empty means no egress, whatever `net.fetch` says.
   */
  net?: { domains?: PluginNetDomain[] };
  engines?: { piDesktop?: string };
  activationEvents?: string[];
};

export type PluginSessionSourceContrib = {
  id: string;
  label?: string | PluginLocalizedString;
};

/** A user-invoked transformation of the current Composer text. */
export type PluginComposerTransformContrib = {
  id: string;
  title: string | PluginLocalizedString;
  undoTitle?: string | PluginLocalizedString;
};

/** Input excludes conversation history, attachments, and file paths. */
export type PluginComposerTransformInput = {
  id: string;
  text: string;
  modelKey?: string;
};


export type PluginSessionMessage =
  | { role: "user"; content: string; createdAt: string }
  | {
      role: "assistant";
      content: string;
      createdAt: string;
      modelId?: string;
      providerId?: string;
    }
  | {
      role: "tool";
      content: string;
      createdAt: string;
      toolName: string;
      toolCallId: string;
      toolStatus: "success" | "error";
      toolArgs?: unknown;
      toolResult?: unknown;
    };

export type PluginSessionImportInput = {
  source: string;
  externalId: string;
  title: string;
  /** Explicit host project created through `pi.project.create`; omitted stays unbound. */
  projectId?: number | null;
  projectPath?: string | null;
  modelId?: string | null;
  providerId?: string | null;
  createdAt: string;
  updatedAt: string;
  messages: PluginSessionMessage[];
};

export type PluginSessionImportResult = {
  sessionId: string;
  imported: boolean;
  skipped: boolean;
};

export type PluginSessionBatchImportInput = {
  source: string;
  sessions: Array<Omit<PluginSessionImportInput, "source">>;
  mode?: "skip" | "fail";
};

export type PluginSessionBatchImportResult = {
  results: Array<{
    externalId: string;
    sessionId: string | null;
    status: "imported" | "skipped" | "failed";
    errorCode?: string;
    errorMessage?: string;
  }>;
  imported: number;
  skipped: number;
  failed: number;
};

export type PluginProjectRecord = {
  projectId: number;
  path: string;
  name: string;
};

/** One registered folder; paths are metadata and do not grant filesystem access. */
export type PluginWorkspaceRoot = {
  path: string;
  name: string;
  primary: boolean;
};

/** One durable row in the host's projects table, including ungrouped projects. */
export type PluginProjectInfo = {
  /** Base-10 projects.id, without a prefix. Stable for the lifetime of the row;
   * distinct from workspace.get().projectId, which identifies a project group. */
  projectId: string;
  name: string;
  /** This row's workspace identity; remote-project: identities remain opaque. */
  primaryPath: string;
  /** Non-empty, primary first, followed by this primary's registered group roots. */
  roots: PluginWorkspaceRoot[];
};

export type PluginSessionListItem = {
  sessionId: string;
  title: string;
  source: string;
  /** The import source's id; `null` for a session this plugin did not import. */
  externalId: string | null;
  projectId: number | null;
  messageCount: number;
  originKind: "imported" | "created";
  bound: { workspace: boolean; model: boolean };
  createdAt: string;
  updatedAt: string;
};

export type PluginSessionListResult = {
  items: PluginSessionListItem[];
  nextCursor?: string;
};

export type PluginSessionGetResult = {
  sessionId: string;
  title: string;
  /** The import source's id; `null` for a session this plugin did not import. */
  externalId: string | null;
  originKind: "imported" | "created";
  projectId: number | null;
  projectPath: string | null;
  modelId: string | null;
  providerId: string | null;
  history: {
    projectPath: string | null;
    modelId: string | null;
    providerId: string | null;
  };
  messageCount: number;
  createdAt: string;
  updatedAt: string;
};

/** Bounded first-turn data for an eligible default-titled session, never a full transcript. */
export type PluginAutoTitleContext = {
  sessionId: string;
  expectedTitle: string;
  userPrompt: string;
  assistantReply?: string;
  modelKey?: string;
};

/**
 * One completed turn as a flat fact row (`usage.read`). The host serves raw
 * counters — per-turn tokens and identifiers only; no message body ever
 * crosses the bridge, and every dashboard shape (streaks, heatmaps, shares)
 * stays the plugin's own computation.
 */
export type PluginUsageTurn = {
  turnId: string;
  sessionId: string;
  sessionTitle: string | null;
  projectId: number | null;
  /**
   * Model the turn was admitted with. Counters cover the whole turn, which may
   * include requests after a mid-turn model switch or subagents on other models.
   */
  providerId: string | null;
  modelId: string | null;
  startedAt: number;
  endedAt: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
};

/**
 * A keyset-paginated page of completed turns, ordered by `endedAt`
 * ascending. `nextCursor` is opaque: pass it back as `cursor` to fetch the
 * next page; it is `null` when the window is exhausted.
 */
export type PluginUsageTurnPage = {
  turns: PluginUsageTurn[];
  nextCursor: string | null;
};

export type PluginSessionMessageResult = {
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  contentTruncated?: boolean;
  createdAt: string;
  /** `external` for imported history, `desktop` for a host-created session. */
  origin: "external" | "desktop";
  tool?: {
    name: string;
    callId: string;
    status: "success" | "error";
    args?: unknown;
    result?: unknown;
  };
};

export type PluginSessionMessageListResult = {
  items: PluginSessionMessageResult[];
  nextCursor?: string;
};

/**
 * One message a plugin writes (`session.update.all`). The `id` is optional:
 * the host generates one when it is absent, and a supplied id makes a retried
 * write idempotent instead of appending the row twice.
 */
export type PluginSessionMessageInput = {
  id?: string;
  role: "user" | "assistant" | "tool";
  content: string;
  /** Monotonic RFC3339 within one call, newest last. */
  createdAt: string;
  modelId?: string;
  providerId?: string;
  toolName?: string;
  toolCallId?: string;
  toolStatus?: "success" | "error";
  toolArgs?: unknown;
  toolResult?: unknown;
};

/** Result of `pi.session.appendMessage`. */
export type PluginSessionAppendResult = {
  messageId: string;
};

/** Result of `pi.session.replaceMessages`. */
export type PluginSessionReplaceResult = {
  /** Rows the rewritten transcript now holds. */
  messageCount: number;
};

/** Result of `pi.session.deleteMessage`; a missing target is a no-op, not an error. */
export type PluginSessionDeleteMessageResult = {
  deleted: boolean;
  deletedCount: number;
};

/** Result of `pi.session.truncateFrom`. */
export type PluginSessionTruncateResult = {
  keptCount: number;
  discardedCount: number;
};

export type PluginSettingType =
  | "string"
  | "number"
  | "boolean"
  | "select"
  | "json"
  | "shortcut";

export type PluginSettingOption = {
  label: string;
  value: string | number | boolean;
};

export type PluginSettingContrib = {
  key: string;
  /** Author-language label for the generated sheet. Not a locale map (ADR 0280). */
  title: string;
  /** Author-language help text for the generated sheet. */
  description?: string;
  type: PluginSettingType;
  default?: unknown;
  enum?: PluginSettingOption[];
  /** Recognized so the validator can reject secrets until secure storage exists. */
  secret?: boolean;
  /** Shortcut settings invoke this command in the current app window. */
  command?: string;
  /** Reserved for the future; only plugin-local shortcuts are accepted today. */
  scope?: "plugin";
};

export type PluginSkillContrib = {
  /** Plugin-local skill id. Defaults to the file name without its extension. */
  id?: string;
  /** Relative path to the skill document. */
  path: string;
  /** Overrides the `name` parsed from the document front matter. */
  name?: string;
  /** Overrides the `description` parsed from the document front matter. */
  description?: string;
};

export type PluginThemeContrib = {
  id: string;
  label: string;
  /** Relative path to a `.css` file contributed by the plugin. */
  path: string;
  /** Base palette the overrides are layered on. Defaults to `dark`. */
  base?: "light" | "dark";
  /**
   * Package-relative or absolute paths (extension whitelist, 4 MB summed) this theme's CSS may
   * reference with `url()`. The host rewrites each matching reference to its own
   * `plugin-asset://` scheme; anything not declared here is still refused.
   */
  assets?: string[];
  /** Values accepted by the typed `pi.themes.setVariables` API. */
  variables?: PluginThemeVariableContrib[];
};

/**
 * Data only: the host owns every DOM node, style, and interaction for this
 * Settings destination so a scenic canvas never sits behind a plugin document.
 */
export type PluginScenicThemesContrib = {
  id: string;
  label: PluginLocalizedString;
  description: PluginLocalizedString;
  keywords?: PluginLocalizedString[];
  icon: "palette";
  themes: PluginScenicThemeCardContrib[];
};

export type PluginScenicThemeCardContrib = {
  themeId: string;
  label: PluginLocalizedString;
  description: PluginLocalizedString;
  previewAsset: string;
};

/** Wire format a contributed provider may declare. Absent means `chat_completions`. */
export const PLUGIN_PROVIDER_API_STYLES = [
  "chat_completions",
  "opencode_go",
  "responses",
  "anthropic_messages",
  "google_generative_ai",
  "openai_codex_responses",
  "pi_messages",
] as const;

export type PluginProviderApiStyle = (typeof PLUGIN_PROVIDER_API_STYLES)[number];

/**
 * Credential a contributed provider accepts. Absent means `api_key`.
 */
export const PLUGIN_PROVIDER_AUTH_KINDS = ["api_key", "none", "oauth"] as const;

export type PluginProviderAuthKind = (typeof PLUGIN_PROVIDER_AUTH_KINDS)[number];

/** Host-rendered sign-in metadata for an OAuth provider contribution. */
export type PluginProviderOAuthContrib = {
  loginLabel?: string;
  isSubscription?: boolean;
};

/** Secret state stored encrypted by the Host and passed only to the plugin callback. */
export type PluginProviderOAuthCredential = {
  accessToken: string;
  refreshToken?: string;
  /** Unix epoch milliseconds. Omit when the access token does not expire. */
  expiresAt?: number;
  accountLabel?: string;
  headers?: Record<string, string>;
};

export type PluginProviderOAuthPrompt = {
  type: "text" | "secret" | "select" | "manual_code";
  message: string;
  placeholder?: string;
  options?: Array<{ id: string; label: string; description?: string }>;
};

/** Non-secret progress the Host may show during a plugin-owned OAuth flow. */
export type PluginProviderOAuthEvent =
  | { kind: "info"; message: string; links?: Array<{ url: string; label?: string }> }
  | { kind: "authUrl"; url: string; instructions?: string }
  | {
      kind: "deviceCode";
      userCode: string;
      verificationUri: string;
      intervalSeconds?: number;
      expiresInSeconds?: number;
    }
  | { kind: "progress"; message: string };

export type PluginProviderOAuthRequest = {
  operation: "login" | "refresh";
  /** Plugin-local provider contribution id. */
  providerId: string;
  /** Present during login; use it for Host-rendered prompts and progress. */
  loginId?: string;
  /** Present during refresh; never sent to the renderer or Agent Runtime. */
  credential?: PluginProviderOAuthCredential;
};

/** Runtime context for a provider OAuth callback. */
export type PluginProviderOAuthContext = {
  /** Aborted when the user cancels sign-in, the plugin unloads, or the call times out. */
  signal: AbortSignal;
};

/** Upper bound on the model list of one contributed provider. */
export const MAX_PLUGIN_PROVIDER_MODELS = 64;

/** One model a contributed provider exposes to the model picker. */
export type PluginProviderModelContrib = {
  /** Model id sent on the wire, 1..256 characters. */
  id: string;
  /** Label shown in the picker; the id when omitted. */
  name?: string;
  /** Context window in tokens; the runtime default when omitted. */
  contextWindow?: number;
  /** Max output tokens; the runtime default when omitted. */
  maxTokens?: number;
  /** Whether the model accepts image input. */
  supportsImages?: boolean;
  /**
   * Thinking levels the picker may offer for this model, most restrictive
   * first (e.g. `["off", "low", "high"]`). Names outside the canonical set are
   * dropped. Omit for a model that exposes no reasoning control.
   */
  thinkingLevels?: string[];
  /**
   * Which of `thinkingLevels` a new session opens on. Ignored unless it names
   * one of them. Omit to let the runtime pick the first available level.
   */
  defaultThinkingLevel?: string;
  /** Chat Completions reasoning_effort support; omit to use host compatibility defaults. */
  supportsReasoningEffort?: boolean;
  /** Whether Anthropic Messages requests can replay unsigned thinking blocks. */
  allowEmptyThinkingSignature?: boolean;
};

/**
 * One provider a plugin adds to Settings' provider list. The row appears as
 * `plugin:<pluginId>:<id>` and is read-only in Settings. API-key credentials
 * stay in the Host; OAuth callbacks can access only this provider's own OAuth
 * credential under the `provider.oauth` permission.
 */
export type PluginProviderContrib = {
  /** Plugin-local id matching [a-zA-Z][a-zA-Z0-9_-]{0,63}, unique per plugin. */
  id: string;
  /** Display name for the provider row; required and non-empty. */
  name: string;
  /** Optional Add Service chooser group; defaults to the plugin name. */
  category?: string | PluginLocalizedString;
  /** Optional short introduction shown on hover/focus in Add Service. */
  description?: string | PluginLocalizedString;
  /** Vendor the row is attributed to; `custom` when omitted. */
  vendorKey?: string;
  /** Endpoint the runtime reaches; must be an absolute http(s) URL. */
  baseUrl?: string;
  apiStyle?: PluginProviderApiStyle;
  authKind?: PluginProviderAuthKind;
  /** OAuth sign-in metadata; valid only when `authKind` is `oauth`. */
  oauth?: PluginProviderOAuthContrib;
  /** Up to 64 models with unique ids. An empty list enables endpoint discovery after key setup. */
  models: PluginProviderModelContrib[];
};

/**
 * Native window chrome a theme may ask for. Only honoured while one of this
 * plugin's themes is the selected theme, and only with the
 * `ui.window.appearance` grant.
 */
export type PluginWindowAppearanceContrib = {
  /** `#rrggbb` or `#rrggbbaa`, applied per resolved palette; Windows 11 flattens alpha over the built-in palette. */
  backgroundColor?: { light?: string; dark?: string };
  /** Windows main-window radius request in DIP; Windows 11 uses the system radius for positive values. */
  cornerRadius?: number;
};

export const MAX_WINDOW_CORNER_RADIUS = 24;

/** The only colour form a contributed window background may take. */
export const WINDOW_BACKGROUND_COLOR_PATTERN = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;

export function isWindowBackgroundColor(value: unknown): value is string {
  return typeof value === "string" && WINDOW_BACKGROUND_COLOR_PATTERN.test(value);
}

export type PluginMcpServerContrib = {
  id: string;
  label?: string;
  transport: "stdio" | "http";
  /** stdio only: bare PATH name or plugin-relative executable. */
  command?: string;
  args?: string[];
  /** stdio only: literal values, or `{ "setting": "<key>" }` to read plugin settings. */
  env?: Record<string, string | { setting: string }>;
  /** http only: an absolute `http://` or `https://` endpoint. */
  url?: string;
  headers?: Record<string, string | { setting: string }>;
};

export type PluginServiceContrib = {
  id: string;
  label?: string;
  /** Restart the plugin process when it exits unexpectedly. Defaults to true. */
  autoRestart?: boolean;
};

export type PluginBusContrib = {
  /** Topics this plugin may publish to. */
  publish?: string[];
  /** Topic patterns this plugin may subscribe to. */
  subscribe?: string[];
};
/** One system-wide accelerator a plugin declares (`keyboard.globalShortcut`). */
export type PluginGlobalShortcutContrib = {
  /** Local id, unique inside the plugin; also the handle later handed back. */
  id: string;
  /**
   * Command to run, which must be declared in `contributes.commands`. A
   * shortcut carries no payload and can only reach this plugin's own commands.
   */
  command: string;
  /**
   * Accelerator the host registers until the user overrides it. The host
   * reports an OS-reserved or already-claimed accelerator as a registration
   * error rather than silently replacing the other owner.
   */
  default?: string;
};

/** One accelerator the host currently holds for this plugin. */
export type PluginGlobalShortcut = {
  id: string;
  accelerator: string;
  command: string;
  /** False when the OS or another owner holds the accelerator instead. */
  registered: boolean;
  /** Why registration failed, when it did. */
  error?: string;
};

/**
 * Icon tokens a docked view may name.
 *
 * Deliberately a closed set drawn from the host's own icon library rather than
 * a plugin-supplied SVG: the icon is rendered inside the host's chrome, next to
 * first-party controls, so accepting plugin markup there would add an injection
 * surface and let a plugin impersonate host UI for nothing gained. An unknown
 * token is not an error — the host falls back to a lettered tile — so this list
 * can grow without invalidating installed plugins.
 */
export const PLUGIN_VIEW_ICONS = [
  "bell",
  "book",
  "bot",
  "branch",
  "browser",
  "chat",
  "clock",
  "diff",
  "files",
  "folder",
  "image",
  "key",
  "link",
  "list-checks",
  "palette",
  "plug",
  "pull-request",
  "search",
  "server",
  "shield",
  "sparkles",
  "target",
  "terminal",
  "workflow",
  "wrench",
] as const;

export type PluginViewIcon = (typeof PLUGIN_VIEW_ICONS)[number];

/** Payload for pluginBridge.invoke("view.setLayout", request). */
export type PluginViewLayoutRequest =
  | { mode: "focus" | "split" | "exit" | "trial" }
  | { mode: "edit"; width?: number };
/** Payload for pluginBridge.invoke("view.setPlacement", request). */
export type PluginViewPlacementRequest = { placement: "docked" | "detached" };
/** Payload of the `view:placement` event. */
export type PluginViewPlacementEvent = { placement: "docked" | "detached" };

/** User-selected transcript text sent to a single docked view. */
export type PluginViewSelection = { sessionId: string; text: string };

/**
 * One surface the plugin docks inside the host's work panel.
 *
 * A view is the same isolated web page as `ui.panel`, rendered in the panel
 * column instead of a separate window. A plugin may declare several: a Git
 * plugin can ship "Changes" and "History" as two independent entries.
 */
export type PluginViewContrib = {
  /** Also offer this view in the context menu for selected transcript text. */
  acceptsTranscriptSelection?: boolean;
  /** Plugin-local view id; `<pluginId>/<id>` addresses it globally. */
  id: string;
  /** Menu label. Localized objects are resolved against the host locale. */
  title: PluginLocalizedString | string;
  /** Token from `PLUGIN_VIEW_ICONS`; anything else renders as a letter tile. */
  icon?: string;
  /** Relative path to the view's HTML entry. */
  entry: string;
  /** Ascending sort key within the plugin-views menu group. Defaults to 0. */
  order?: number;
  /**
   * Where the host offers the view. `"workPanel"` (default) docks it in a
   * conversation's work panel; `"sidebar"` adds an entry to the sidebar's
   * primary navigation and shows the view as a full page in the main area.
   */
  placement?: PluginViewPlacement;
  /**
   * Initial work panel presentation. `focus` maximizes the dock and hides the
   * sidebar; `wideSplit` opens the widest temporary split that keeps chat
   * visible; `split` keeps chat alongside the dock. Work panel only.
   */
  layout?: PluginViewLayout;
  /** Offer a work panel shortcut alongside sidebar pages. */
  sidebarEntry?: boolean;
  /**
   * Sidebar views only. Names another view of the same plugin (a plugin-local
   * view id, never a cross-plugin id) to open in the work panel instead. When
   * a local session is active, the sidebar entry opens that work panel view;
   * without a session the entry keeps its normal sidebar page. The host
   * resolves the target against the plugin's available work panel views and
   * falls back to the normal entry when it cannot be opened.
   */
  dockTarget?: string;
  /**
   * How many live instances of the view exist, and so which context one
   * instance serves. `"global"` (default) keeps one page for the whole app;
   * `"project"` keeps one page per project, so switching between
   * conversations of the same project neither swaps nor reloads it;
   * `"session"` keeps one page per conversation. The host names the
   * instance's context in the entry URL: `piViewScope`, plus `piProjectPath`
   * for project and session scope and `piSessionId` for session scope.
   */
  scope?: PluginViewScope;
};

export const PLUGIN_VIEW_PLACEMENTS = ["workPanel", "sidebar"] as const;
export const PLUGIN_VIEW_SCOPES = ["global", "project", "session"] as const;
export type PluginViewScope = (typeof PLUGIN_VIEW_SCOPES)[number];
export type PluginViewPlacement = (typeof PLUGIN_VIEW_PLACEMENTS)[number];
export const PLUGIN_VIEW_LAYOUTS = ["focus", "wideSplit", "split"] as const;
export type PluginViewLayout = (typeof PLUGIN_VIEW_LAYOUTS)[number];

export type PluginCommand = {
  id: string;
  title: string;
  keywords?: string[];
  category?: string;
  run: () => Promise<void> | void;
};

export type PluginSpeechRole = "transcribe" | "synthesize";

export type PluginSpeechHandleInput = {
  protocol: string;
  role: PluginSpeechRole;
  modelId: string;
  voice?: string;
  format?: string;
  extra?: Record<string, string>;
  text?: string;
  language?: string;
  audio?: { mimeType: string; data: string };
};

export type PluginSpeechHandleResult =
  | { kind: "text"; text: string }
  | { kind: "audio"; mimeType: string; data: string }
  | {
      kind: "http";
      call: {
        url: string;
        method?: "GET" | "POST";
        headers?: Record<string, string>;
        body?: unknown;
        parse: "bytes" | "json-text" | "json-path" | "openai-transcription" | "openai-chat-audio";
        jsonPath?: string;
      };
    };

export type PluginSpeechAdapter = {
  protocol: string;
  label: string;
  roles: PluginSpeechRole[];
  handle: (input: PluginSpeechHandleInput) => Promise<PluginSpeechHandleResult> | PluginSpeechHandleResult;
};

export type PluginTool = {
  name: string;
  description: string;
  risk?: "low" | "medium" | "high";
  /**
   * Action names that may run in Plan or Goal mode. Omitted or empty
   * means the tool is hidden from the model in those modes (ADR 0211).
   * Only meaningful when the schema has an `action` enum and every
   * entry is a value of that enum; the host enforces the restriction
   * even if a plugin mis-declares, so misuse is caught at execute time.
   */
  planSafeActions?: readonly string[];
  schema?: unknown;
  execute: (args: unknown, ctx?: PluginToolExecContext) => Promise<unknown> | unknown;
};

export type PluginToolExecContext = {
  /** Root managed session, including for delegated calls. */
  sessionId?: string;
  /**
   * Delegation instance ID for a delegated call, assigned by the host; absent
   * on root calls.
   */
  agentId?: string;
  /**
   * Trusted role name recorded by the host for a delegated call; absent on
   * root calls or when the delegation has no role.
   */
  agentRole?: string;
  runId?: string;
  projectId?: string;
  /** Originating root turn, even if a background task outlives it. */
  turnId?: string;
  /** Runtime ID of this tool call, not the parent Task call or transport request. */
  toolCallId?: string;
  mode?: "agent" | "plan" | "goal";
  /** Executor model for this session, `providerId/modelId`. Configuration, not transcript. */
  modelKey?: string;
  thinkingLevel?: string;
  signal?: AbortSignal;
  log: (msg: string) => void;
};

export type PluginModelInfo = {
  key: string;
  providerId: string;
  providerName: string;
  modelId: string;
  label: string;
  /** User-configured display alias; the key remains the model identity. */
  alias?: string;
  /** Whether the user enabled this binding for AI-driven delegation. */
  availableForSubagents?: boolean;
  /** The host's default launch model, when it is present in this ready catalog. */
  isDefault?: boolean;
  supportsReasoning: boolean;
  thinkingLevels: string[];
};

export type PluginLlmMessage = {
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  toolName?: string;
};

export type PluginLlmContext = {
  sessionId: string;
  modelKey: string | null;
  thinkingLevel?: string;
  messages: PluginLlmMessage[];
  truncated: boolean;
};


export type PluginSessionDirectory = Pick<PluginActiveSession, "sessionId" | "projectPath"> & {
  readonly path: string;
};

/** What `pi.ui.revealView` accepts: which of the plugin's views, showing what. */
export type PluginRevealViewInput = {
  /**
   * One of the plugin's own views: a work panel view or a sidebar page.
   * Omitting it names the view only when the plugin contributes exactly one
   * work panel view (a sidebar page beside it is not counted); a plugin that
   * declares no work panel view may omit it for its one sidebar page.
   */
  readonly viewId?: string;
  /** Opaque subject for either placement, the same value `piViewOpen` carries. */
  readonly location?: string;
  /**
   * The session whose work panel should show the view. Omitting it means the
   * session the user is looking at right now; naming a session that is no
   * longer active is refused instead of opening a view on a stale panel.
   */
  readonly sessionId?: string;
};

export type PluginCompleteInput = {
  modelKey: string;
  thinkingLevel?: string;
  system?: string;
  messages?: Array<{ role: "user" | "assistant"; content: string }>;
  includeSessionContext?: boolean;
};

export type PluginCompleteResult = {
  text: string;
  modelKey: string;
  thinkingLevel?: string;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
};

/** Thinking levels accepted by headless plugin runs. Availability depends on the model. */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type PluginRunEvent = {
  runId: string;
  type: "text" | "turn" | "tool" | "state" | "delegate";
  text?: string;
  name?: string;
  turn?: number;
  state?: string;
  target?: string;
};

export type PluginRunInput = {
  action?: "start";
  agentId?: string;
  /** Headless runs do not activate Plan, Goal, or arbitrary extensions. */
  mode?: "agent";
  /** May restrict the run; never grants write access. */
  permissionMode?: "readOnly" | "acceptEdits";
  modelKey: string;
  thinkingLevel?: ThinkingLevel;
  /** The entire initial message context, in order. No active chat is inherited. */
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  system?: string;
  /** Optional workflow group for provider prompt caching, not a conversation ID. */
  cacheKey?: string;
  /** Explicit tool names. Defaults to no tools; tool authorization still applies. */
  tools?: string[];
  /** Maximum model turns, an integer from 1 through 32 (default: 8). */
  maxTurns?: number;
  maxTokens?: number;
  /** Run-wide time budget in milliseconds, an integer from 1 through 300000 (default: 120000). */
  timeoutMs?: number;
  /** Opt in to saving a temporary chat. Requires the separate `session.import` grant. */
  keepTemporaryChat?: boolean;
  background?: boolean;
  session?: {
    id?: string;
    projectId?: string;
    persist?: boolean;
    visible?: boolean;
    title?: string;
  };
  scope?: { readOnly?: boolean; paths?: string[]; targets?: string[] };
  context?: {
    projectInstructions?: boolean;
    skills?: string[];
    memory?: boolean;
    defaultPrompt?: boolean;
  };
  attachments?: { mimeType: string; data: string }[];
  onEvent?: (event: PluginRunEvent) => void;
};

export type PluginRunResult = {
  runId: string;
  sessionId?: string;
  /** A save error is separate from the outcome of the run. */
  saveError?: string;
  /** Sanitized terminal failure. Never contains raw provider or tool messages. */
  error?: {
    code: string;
    stage: "setup" | "context" | "model" | "validation" | "tool" | "finalize";
    retryable: boolean;
    toolName?: string;
    turn?: number;
  };
  recoveredToolErrors?: number;
  retryCount?: number;
  /** Accepted sends that never reached a model dispatch. */
  pendingMessageCount?: number;
  undeliveredMessageIds?: string[];
  text: string;
  stopReason: "completed" | "max_turns" | "max_tokens" | "timeout" | "denied" | "failed" | "cancelled";
  turns: number;
  toolCalls: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    /** Some usage was not reported by the provider. An explicit zero is still a report. */
    incomplete: boolean;
  };
};

export type PluginRunControl =
  | { action: "stop" | "pause" | "resume" | "status"; runId: string }
  | { action: "send"; runId: string; messages: { role: "user"; content: string }[] };

export type PluginRunStatus = {
  runId: string;
  /** Returned in message order by send; acceptance does not guarantee dispatch. */
  acceptedMessageIds?: string[];
  agentId?: string;
  sessionId?: string;
  state: "queued" | "running" | "paused" | "stopping" | "finished";
  result?: PluginRunResult;
};

export type PluginServiceContext = {
  /** Appends a line to the plugin's host log. */
  log: (msg: string) => void;
};

export type PluginService = {
  /** Must match a `contributes.services[].id` entry. */
  id: string;
  start: (ctx: PluginServiceContext) => Promise<void> | void;
  stop?: () => Promise<void> | void;
};

export type PluginBusMessage = {
  topic: string;
  /** Plugin id of the publisher. */
  from: string;
  payload?: unknown;
  /** ISO timestamp assigned by the host. */
  at: string;
};

export type PluginNotificationPermission =
  | "granted"
  | "denied"
  | "unknown"
  | "unsupported";

export type PluginNativeNotificationInput = {
  title: string;
  body?: string;
};

export type PluginNativeNotificationResult = {
  shown: boolean;
  permission: PluginNotificationPermission;
};

export type ClipboardHistoryEntry =
  | {
      type: "text";
      text: string;
      capturedAt: string;
    }
  | {
      type: "image";
      format: "png" | "jpeg" | "webp";
      data: Uint8Array;
      width: number;
      height: number;
      capturedAt: string;
    };

/** One entry returned by `fs.list`, relative to the rule's root. */
export type PluginFsEntry = {
  name: string;
  /** Root-relative path, usable directly with `fs.readText` / `fs.list`. */
  path: string;
  isDirectory: boolean;
  /** Files only. */
  size?: number;
  /** Files only; milliseconds since the Unix epoch. */
  mtimeMs?: number;
};

export type PluginFsStat = {
  size: number;
  mtimeMs: number;
};

export type PluginFsRange = {
  bytes: Uint8Array;
  totalSize: number;
};

export type PluginDesktopOperation = {
  id: string;
  description: string;
  risk: "read" | "write" | "dangerous";
};

export type PluginDesktopInvokeInput = {
  operation: string;
  args?: unknown[];
  confirm?: boolean;
};
/** One capturable audio endpoint (`audio.capture.background`). */
export type PluginAudioInputDevice = {
  /** Opaque host id; `""` names the system default input. */
  deviceId: string;
  label: string;
  /** The entry the host picks when `deviceId` is omitted. */
  isDefault: boolean;
};

/** A capture the host is holding for this plugin. */
export type PluginAudioCaptureState = {
  active: boolean;
  streamId?: string;
  deviceId?: string;
  label?: string;
  sampleRate?: number;
  channels?: number;
  startedAtMs?: number;
  /** Frames the host dropped because the plugin did not drain its queue in time. */
  droppedFrames: number;
};

/** One PCM frame delivered through `pi.audio.onInputFrame`. */
export type PluginAudioInputFrame = {
  streamId: string;
  /** Monotonic per stream; a gap means dropped frames, not reordered ones. */
  sequence: number;
  timestampMs: number;
  sampleRate: number;
  channels: number;
  format: "pcm16";
  /** Little-endian signed 16-bit samples, interleaved when `channels` is 2. */
  data: Uint8Array;
};

export type PluginAudioOpenInputOptions = {
  /** From `pi.audio.getInputDevices`; omitted means the system default. */
  deviceId?: string;
  sampleRate?: number;
  channels?: number;
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
};

/** An open capture (`pi.audio.openInput`). */
export type PluginAudioInputSession = {
  streamId: string;
  sampleRate: number;
  channels: number;
  deviceId?: string;
  label?: string;
};

export type PluginAudioOpenOutputOptions = {
  sampleRate: number;
  channels?: number;
  format?: "pcm16";
};

/** An open playback queue (`pi.audio.openOutput`). */
export type PluginAudioOutputSession = {
  streamId: string;
  sampleRate: number;
  channels: number;
  format: "pcm16";
};

/** Input for `pi.net.websocket.connect` (`net.websocket`). */
export type PluginWebSocketConnectInput = {
  /** Absolute `ws://` / `wss://` URL; its host must be in `manifest.net.domains`. */
  url: string;
  headers?: Record<string, string>;
  protocols?: string[];
  timeoutMs?: number;
};

export type PluginWebSocketOpenEvent = { socketId: string; protocol: string };

export type PluginWebSocketMessageEvent = {
  socketId: string;
  /** Text frames arrive as `string`; binary frames arrive as bytes. */
  data: string | Uint8Array;
};

export type PluginWebSocketCloseEvent = {
  socketId: string;
  code: number;
  reason: string;
  /** False when the connection failed rather than closed cleanly. */
  wasClean: boolean;
};

export type PluginWebSocketErrorEvent = {
  socketId: string;
  code: string;
  message: string;
};

/** Classified preview returned by `fs.readPreview`. */
export type PluginFsPreview = {
  kind: "text" | "image" | "binary" | "tooLarge";
  /** UTF-8 file content when kind is `"text"`. */
  content?: string;
  /** Base64 data URL when kind is `"image"`. */
  dataUrl?: string;
  size: number;
  /** Available for brokered remote previews. */
  mtimeMs?: number;
};

/** Reject a file response if the workspace changed while a view was loading it. */
export type PluginFsReadOptions = { workspacePath: string };

/**
 * The appearance the host is currently showing. Mirrors `PluginAppearance` in
 * the desktop's plugin panel chrome; keep the two shapes identical.
 */
export type PluginAppearance = {
  /** Raw preference: "light" | "dark" | "system" | "plugin:<pluginId>:<themeId>". */
  theme: string;
  /** Resolved palette: "light" | "dark", or "system" when unresolved. */
  base: "light" | "dark" | "system";
  /** Active app language tag (e.g. "en", "zh-CN"). */
  locale: string;
  /**
   * The host's Appearance type scale (D343 / ADR 0180); `1` is the product
   * default and the field is absent on hosts older than it.
   *
   * A docked plugin view page is already zoomed by this factor by the host, so
   * do NOT multiply CSS font sizes or page zoom by it — that scales the same
   * content twice. Use it only for logic that needs the number itself: canvas,
   * PDF, image, or any other surface that is not sized by CSS.
   */
  fontScale?: number;
  /** The active contributed theme, when the preference selects one. */
  pluginTheme: { id: string; base: "light" | "dark"; css: string } | null;
};

/** Built-in theme preference, or a registered `plugin:<pluginId>:<themeId>` id. */
export type AppThemePreferenceId = "system" | "light" | "dark" | `plugin:${string}`;

/** Coordinates are CSS pixels in a synthetic scene, never a user's page. */
export interface PluginThemePreviewInput {
  action: "render" | "components" | "inspect" | "interact" | "hitTest" | "dispose" | "validate" | "capabilities";
  css?: string;
  base?: "dark" | "light";
  scene?: string;
  width?: number;
  height?: number;
  component?: string;
  states?: string[];
  x?: number;
  y?: number;
}

/** Runtime theme payload for `pi.themes.upsert`. Sanitized with the load-time rules. */
export type PluginThemeUpsertInput = {
  /** Local theme id (same rules as `contributes.themes[].id`). */
  id: string;
  label: string;
  base: "light" | "dark";
  css: string;
};

/** Lightweight theme row returned by `pi.themes.list`. */
export type PluginThemeSummary = {
  /** Full namespaced id: `plugin:<pluginId>:<themeId>`. */
  id: string;
  themeId: string;
  label: string;
  base: "light" | "dark";
};

export type PluginAppCapabilities = {
  sessionUserMessagePersisted?: boolean;
  composerSuggestionCandidates?: boolean;
  composerSessionSuggestions?: boolean;
  /** Host brings the main window forward for a click-originated `session/open`. */
  sessionOpenActivatesWindow?: boolean;
};


export type PluginSessionTurnStarted = { sessionId: string; turnId: string };
export type PluginSessionUserMessagePersisted = PluginSessionTurnStarted & { messageId: string };

export type PluginModelContextInput = PluginSessionTurnStarted & { projectId?: string; modelKey?: string };
export type PluginModelContextResult = { text: string };

type PluginObservedSessionEvents = {
  "session:artifactsChanged": import("./session-artifacts.js").PluginArtifactsChanged;
  "composer:suggestionRegenerate": PluginSessionTurnStarted & { requestId: string };
  "session:turnStarted": PluginSessionTurnStarted;
  "session:userMessagePersisted": PluginSessionUserMessagePersisted;
  "session:referencesSubmitted": PluginSessionUserMessagePersisted & { references: readonly string[] };
};

export type PluginHostApi = {
  /** Host capabilities are feature flags, not permission grants. */
  app: {
    getVersion: () => Promise<string>;
    /** Active app language. Plugin-owned UI localizes from this (ADR 0280). */
    getLocale: () => Promise<string>;
    getAppearance: () => Promise<PluginAppearance>;
    getCapabilities: () => Promise<PluginAppCapabilities>;
    /**
     * Apply the host's app theme preference (`ui.theme`). Accepts a built-in
     * preference or a currently registered plugin theme id.
     */
    setTheme: (themeId: AppThemePreferenceId) => Promise<void>;
  };
  /** Runtime theme registry for the calling plugin only (`ui.theme`). */
  themes: {
    /** Synthetic fixtures only; requires ui.theme. */
    preview?: (input: PluginThemePreviewInput) => Promise<Record<string, unknown>>;
    trial?: (themeId: string) => Promise<{ confirmed: boolean }>;
    upsert: (input: PluginThemeUpsertInput) => Promise<void>;
    remove: (themeId: string) => Promise<void>;
    list: () => Promise<PluginThemeSummary[]>;
    setVariables: (themeId: string, values: Record<string, number | string>) => Promise<void>;
  };
  plugin: {
    getId: () => string;
    getManifest: () => PluginManifest;
    getSettings: () => Promise<Record<string, unknown>>;
    setSettings: (partial: Record<string, unknown>) => Promise<void>;
    getDataPath: () => Promise<string>;
  };
  commands: {
    register: (command: PluginCommand) => Promise<void>;
    unregister: (id: string) => Promise<void>;
  };
  speech: {
    registerAdapter: (adapter: PluginSpeechAdapter) => Promise<void>;
    unregisterAdapter: (protocol: string) => Promise<void>;
  };
  /**
   * The session's input box (`composer.suggest`). A plugin gets one
   * dismissible line into the placeholder layer of a session whose draft is
   * empty; the user takes it with Tab, drops it with Esc, and typing anything
   * drops it too. Never a message, never a bubble, never a send.
   */
  composer: {
    /**
     * Offer one line for the composer of `sessionId`. Resolves
     * `{ shown: false, reason }` instead of throwing when nothing will show
     * it, so the answer is safe to log. The whole suggestion is cleared by
     * the shell on: typing, pasting, an attachment, a send, a session switch,
     * a new turn, this plugin unloading, a renderer reload, or a window close.
     */
    suggest: (input: PluginComposerSuggestInput) => Promise<PluginComposerSuggestResult>;
    /** Obtain a short-lived, opaque offer target for an eligible Composer. */
    getSuggestionTarget: (input: PluginComposerSuggestionTargetInput) => Promise<string | null>;
    /** Offer up to three alternatives without reading, editing, or sending the draft. */
    suggestCandidates: (input: PluginComposerSuggestCandidatesInput) => Promise<PluginComposerSuggestResult>;
    /** Drop this plugin's suggestion; nothing is shown when it is already gone. */
    clearSuggestion: (input?: PluginComposerClearSuggestionInput) => Promise<{ ok: true }>;
  };
  ui: {
    openPanel: (opts?: { title?: string }) => Promise<void>;
    closePanel: () => Promise<void>;
    showToast: (message: string, level?: "info" | "warn" | "error") => Promise<void>;
    /** Invalidate one declared card for the selected local session; this does not open UI. */
    refreshContextCard: (id: string, sessionId: string) => Promise<void>;
    notify: (input: { title: string; body?: string }) => Promise<void>;
    getNotificationPermission: () => Promise<PluginNotificationPermission>;
    requestNotificationPermission: () => Promise<PluginNotificationPermission>;
    showNativeNotification: (
      input: PluginNativeNotificationInput,
    ) => Promise<PluginNativeNotificationResult>;
    /**
     * Show one of this plugin's own `contributes.views` (`ui.view`): a work
     * panel view in the work panel of a session, or a sidebar view as its
     * center page. A work panel view travels through the same `location`
     * channel the tool launcher and chat file references use, and a live view
     * receives it as a `view:open` push instead of a reload.
     *
     * Rejects with `NOT_FOUND` when `viewId` names no declared view, and with
     * `INVALID_ARGUMENT` when the call omits `viewId` beside several views,
     * when a work panel reveal has no active session, when a named `sessionId`
     * is no longer the one the user is looking at, or when `location` exceeds
     * 8 KiB.
     *
     * A sidebar view opens from the plugin process, its panel or view page
     * (`window.pluginBridge.invoke("ui.revealView", …)`), or a renderer slot,
     * with no gesture required, and carries `location` like a work panel view.
     * Only a trusted user gesture — a real input event handled in that task,
     * not a timer, background refresh, or synthetic event — raises the main
     * window; a background or gesture-free call navigates to the page without
     * taking focus. A global sidebar page opens without an active session; a
     * scoped page follows the current project or conversation.
     */
    revealView: (input?: PluginRevealViewInput) => Promise<void>;
  };
  project: {
    create: (input: { path: string }) => Promise<PluginProjectRecord>;
  };
  /** Host-rendered interaction surface for a declared OAuth provider. */
  providers: {
    oauth: {
      prompt: (loginId: string, input: PluginProviderOAuthPrompt) => Promise<string>;
      notify: (loginId: string, event: PluginProviderOAuthEvent) => Promise<void>;
    };
  };
  workspace: {
    get: () => Promise<{ path: string; name: string; remote?: { path: string; readOnly: true } } | null>;
  };
  projects: {
    /** Read-only durable projects, most recently opened first. No permission
     * required; unavailable hosts return []. Never opens or switches a project. */
    list: () => Promise<PluginProjectInfo[]>;
  };
  /** Reviewed host operations shared with the local MCP control plane. */
  desktop: {
    listOperations: () => Promise<PluginDesktopOperation[]>;
    invoke: (input: PluginDesktopInvokeInput) => Promise<unknown>;
  };
  /**
   * Background microphone capture and streaming playback
   * (`audio.capture.background`, `audio.playback.background`). The host owns
   * the device: plugins exchange PCM frames and never see a device handle.
   */
  audio: {
    getInputDevices: () => Promise<PluginAudioInputDevice[]>;
    openInput: (options?: PluginAudioOpenInputOptions) => Promise<PluginAudioInputSession>;
    closeInput: (streamId: string) => Promise<void>;
    /** Which plugin currently holds an input, if any. */
    getCaptureState: () => Promise<PluginAudioCaptureState>;
    /** Frames arrive at capture pace; a handler that falls behind drops frames. */
    onInputFrame: (handler: (frame: PluginAudioInputFrame) => void) => void;
    offInputFrame: (handler: (frame: PluginAudioInputFrame) => void) => void;
    openOutput: (options: PluginAudioOpenOutputOptions) => Promise<PluginAudioOutputSession>;
    /** Queues PCM16 for playback; rejects when the queue is full. */
    writeOutput: (input: { streamId: string; data: Uint8Array }) => Promise<void>;
    /** Drops queued but unplayed audio — the barge-in primitive. */
    stopOutput: (streamId: string) => Promise<void>;
    closeOutput: (streamId: string) => Promise<void>;
  };
  /** System-wide accelerators, registered and released by the host (`keyboard.globalShortcut`). */
  keyboard: {
    registerGlobalShortcut: (input: {
      id: string;
      accelerator: string;
      command: string;
    }) => Promise<PluginGlobalShortcut>;
    unregisterGlobalShortcut: (id: string) => Promise<void>;
    listGlobalShortcuts: () => Promise<PluginGlobalShortcut[]>;
  };
  /**
   * Paths are relative to the rule's root: the workspace by default, or the
   * directory `requestDirectory` obtained for rules declaring
   * `root: "userSelected"`.
   */
  fs: {
    readText: (pathFromRoot: string) => Promise<string>;
    /** Read the size and modification time of one file without loading it. */
    stat: (pathFromRoot: string, grantId?: string) => Promise<PluginFsStat>;
    /** Read a bounded byte range; `grantId` is only for a dropped-file grant. */
    readRange: (
      pathFromRoot: string,
      byteOffset: number,
      length: number,
      grantId?: string,
    ) => Promise<PluginFsRange>;
    /**
     * Bounded classified preview of one existing readable file. Images return
     * a data URL; text is capped; binary and oversized files are reported
     * without dumping their bytes.
     */
    readPreview: (pathFromRoot: string, options?: PluginFsReadOptions) => Promise<PluginFsPreview>;
    /** Open an existing readable file with the operating system's default app. */
    openDefault: (pathFromRoot: string) => Promise<void>;
    /** Open an existing readable HTML file in the bundled work-panel Browser. */
    openInBrowser: (pathFromRoot: string) => Promise<void>;
    /** Reveal an existing readable file in the operating system's file manager. */
    reveal: (pathFromRoot: string) => Promise<void>;
    writeText: (pathFromRoot: string, content: string) => Promise<void>;
    glob: (pattern: string) => Promise<string[]>;
    /**
     * One directory's entries, sorted by name. Lets a plugin walk a tree lazily
     * instead of pulling a whole-repo `glob` and reassembling it. Directories
     * are always listed so the tree stays navigable; files are filtered by the
     * declared read scope, and heavy or protected directories are skipped.
     */
    list: (pathFromRoot: string, options?: PluginFsReadOptions) => Promise<PluginFsEntry[]>;
    remove: (pathFromRoot: string) => Promise<void>;
    /** Process-only, independent grants. Both fs modes must declare userSelected. */
    projectRoot: (
      input:
        | { kind: "workspace" }
        | { kind: "choose" }
        | { kind: "check"; id: string }
        | { kind: "release"; id: string },
    ) => Promise<{ id: string; path: string } | null>;
    /** Pick this run's shared userSelected root; nothing survives restart. */
    requestDirectory: () => Promise<{ path: string; name: string } | null>;
  };
  agent: {
    registerTool: (tool: PluginTool) => Promise<void>;
    setSessionContext?: (accessKey: string | null) => Promise<void>;
    unregisterTool: (name: string) => Promise<void>;
    complete: (input: PluginCompleteInput) => Promise<PluginCompleteResult>;
    /** Start or control an isolated, bounded run owned by this plugin. Requires `agent.run`. */
    run: {
      (input: PluginRunInput & { background?: false }): Promise<PluginRunResult>;
      (input: (PluginRunInput & { background: true }) | PluginRunControl): Promise<PluginRunStatus>;
      (input: PluginRunInput | PluginRunControl): Promise<PluginRunResult | PluginRunStatus>;
    };
  };
  models: {
    list: () => Promise<PluginModelInfo[]>;
  };
  session: {
    getLlmContext: () => Promise<PluginLlmContext>;
    /** The `session:activated` snapshot, or null without a selection. Neither method accepts a session id. */
    getActive: () => Promise<PluginActiveSession | null>;
    /** Local scratch location only. Requires workspace fs.read; does not extend the plugin's file grants. */
    getActiveDirectory?: () => Promise<PluginSessionDirectory | null>;
    artifacts?: import("./session-artifacts.js").PluginSessionArtifacts;
    getAutoTitleContext: (input: { sessionId: string }) => Promise<PluginAutoTitleContext | null>;
    setAutoTitle: (input: {
      sessionId: string;
      expectedTitle: string;
      title: string;
    }) => Promise<{ updated: boolean }>;
    list: (input?: {
      limit?: number;
      cursor?: string;
      source?: string;
      updatedAfter?: string;
    }) => Promise<PluginSessionListResult>;
    get: (input: { sessionId: string }) => Promise<PluginSessionGetResult>;
    listMessages: (input: {
      sessionId: string;
      limit?: number;
      cursor?: string;
      order?: "asc" | "desc";
      contentLimit?: number;
    }) => Promise<PluginSessionMessageListResult>;
    import: (input: PluginSessionImportInput) => Promise<PluginSessionImportResult>;
    importBatch: (input: PluginSessionBatchImportInput) => Promise<PluginSessionBatchImportResult>;
    rename: (input: { sessionId: string; title: string }) => Promise<{ updated: boolean }>;
    delete: (input: {
      sessionId: string;
      mode?: "trash" | "purge";
    }) => Promise<{ deleted: boolean }>;
    /**
     * Message-level writes. Each one needs `session.update.all` and rewrites the
     * live transcript, so the host refuses while a turn owns the session
     * (`TURN_RUNNING`) and rate-limits the whole group.
     */
    appendMessage: (input: {
      sessionId: string;
      message: PluginSessionMessageInput;
    }) => Promise<PluginSessionAppendResult>;
    replaceMessages: (input: {
      sessionId: string;
      /** At most 2,000 entries; the whole live transcript is rewritten. */
      messages: PluginSessionMessageInput[];
    }) => Promise<PluginSessionReplaceResult>;
    /**
     * Delete one message, or — when it is a user prompt — that prompt and its
     * replies. Needs `session.delete.all`; a missing target is a no-op.
     */
    deleteMessage: (input: {
      sessionId: string;
      messageId: string;
    }) => Promise<PluginSessionDeleteMessageResult>;
    /**
     * Keep the prefix before `fromMessageId` (or the first `keepCount` messages)
     * and discard the rest. Needs `session.delete.all`.
     */
    truncateFrom: (input: {
      sessionId: string;
      fromMessageId?: string;
      keepCount?: number;
    }) => Promise<PluginSessionTruncateResult>;
  };
  /**
   * Read-only completed-turn facts served by the host (`usage.read`). Flat
   * counters and identifiers only — no message body, no write path, and no
   * dashboard shape: streaks, heatmaps, and rankings stay the plugin's own
   * computation on top of these rows.
   */
  usage: {
    listTurns: (input?: {
      /** Inclusive window start in epoch ms. Default: `toMs` minus 30 days. */
      fromMs?: number;
      /** Inclusive window end in epoch ms. Default: now. Window span ≤ 365 days. */
      toMs?: number;
      /** Limit rows to one durable project id. */
      projectId?: number | null;
      /** Limit rows to one session id. */
      sessionId?: string;
      /** Opaque page cursor from the previous `nextCursor`. */
      cursor?: string;
      /** 1..=500 rows per page; default 200. */
      limit?: number;
    }) => Promise<PluginUsageTurnPage>;
  };
  services: {
    /**
     * Register a resident service declared in `contributes.services`. Local
     * bookkeeping only — the host decides when `start` runs.
     */
    register: (service: PluginService) => void;
    /** Drops the registration, stopping the service first if it is running. */
    unregister: (id: string) => Promise<void>;
  };
  bus: {
    publish: (topic: string, payload?: unknown) => Promise<void>;
    /** Resolves to an unsubscribe function. */
    subscribe: (
      topic: string,
      handler: (message: PluginBusMessage) => void,
    ) => Promise<() => Promise<void>>;
  };
  clipboard: {
    readText: () => Promise<string>;
    writeText: (text: string) => Promise<void>;
    getHistory: () => Promise<ClipboardHistoryEntry[]>;
  };
  shell: {
    openExternal: (url: string) => Promise<void>;
  };
  browser: {
    /** Reveal the Browser view for the calling session and wait until it is ready. */
    reveal: () => Promise<void>;
    navigate: (input: { url?: string; path?: string }) => Promise<unknown>;
    action: (input: { action: "back" | "forward" | "reload" | "stop" }) => Promise<void>;
    setBounds: (hole: { x: number; y: number; width: number; height: number }) => Promise<unknown>;
    setVisible: (visible: boolean | { visible: boolean }) => Promise<void>;
    getState: () => Promise<unknown>;
    openExternal: () => Promise<void>;
    snapshot: () => Promise<{ tree: string; url: string; title: string }>;
    screenshot: (input?: { fullPage?: boolean }) => Promise<{
      mimeType: string;
      data: string;
      path?: string;
    }>;
    click: (input: { uid: string }) => Promise<void>;
    fill: (input: { uid: string; text: string }) => Promise<void>;
    evaluate: (input: { expression: string }) => Promise<unknown>;
    console: (input?: { limit?: number }) => Promise<{ messages: unknown[] }>;
    cdp: (input: { method: string; params?: unknown }) => Promise<unknown>;
  };
  net: {
    /** Query before using redirect on hosts that may predate this API. */
    getCapabilities: () => Promise<PluginNetCapabilities>;
    fetch: (input: PluginNetFetchInput) => Promise<PluginNetFetchResult>;
    /**
     * Real-time bidirectional sockets (`net.websocket`). A connect is confined
     * to `manifest.net.domains` exactly like `fetch`, and the host closes every
     * socket the plugin still holds when it unloads.
     */
    websocket: {
      connect: (input: PluginWebSocketConnectInput) => Promise<{ socketId: string }>;
      send: (input: { socketId: string; data: string | Uint8Array }) => Promise<void>;
      close: (input: { socketId: string; code?: number; reason?: string }) => Promise<void>;
    };
  };
  events: {
    on: {
      <K extends keyof PluginObservedSessionEvents>(event: K, handler: (payload: PluginObservedSessionEvents[K]) => void): void;
      (event: string, handler: (...args: unknown[]) => void): void;
    };
    off: {
      <K extends keyof PluginObservedSessionEvents>(event: K, handler: (payload: PluginObservedSessionEvents[K]) => void): void;
      (event: string, handler: (...args: unknown[]) => void): void;
    };
  };
};

export type PluginModule = PluginContextCardHooks & {
  onLoad?: () => Promise<void> | void;
  onUnload?: () => Promise<void> | void;
  /** Performs OAuth login or refresh for one `contributes.providers` entry. */
  onProviderOAuth?: (
    request: PluginProviderOAuthRequest,
    context: PluginProviderOAuthContext,
  ) => Promise<PluginProviderOAuthCredential> | PluginProviderOAuthCredential;
  /** Optional fixed-channel operations for an isolated plugin panel. */
  onPanelInvoke?: (channel: string, payload: unknown) => Promise<unknown> | unknown;
  /**
   * Answers the renderer entry's `plugin.call` for a method listed in
   * `manifest.rendererCallMethods`. `args` defaults to `{}`; the answer must
   * be JSON. Throw an `Error` with a `code` to hand that code to the caller.
   */
  onRendererCall?: (method: string, args: unknown) => Promise<unknown> | unknown;
  /** Handle one explicitly invoked Composer text action. */
  onComposerTransform?: (
    input: PluginComposerTransformInput,
  ) => Promise<string> | string;
  onModelContext?: ContextHook<PluginModelContextInput>;
  onSessionContext?: ContextHook<PluginModelContextInput & { reason: "initial" | "after_compaction" }>;
};

type ContextHook<Input> = (input: Input, context: { signal: AbortSignal }) => PluginModelContextResult | void | Promise<PluginModelContextResult | void>;

/** Upper bound on system-wide accelerators one plugin may declare. */
export const MAX_GLOBAL_SHORTCUTS_PER_PLUGIN = 8;

export const PLUGIN_PERMISSIONS = [
  "ui.panel",
  "ui.view",
  "ui.contextCards",
  "ui.microphone",
  "ui.theme",
  "ui.settings",
  "ui.window.appearance",
  "clipboard.read",
  "clipboard.write",
  "notify",
  "fs.read",
  "fs.write",
  "fs.delete",
  "agent.tool.register",
  "agent.prompt.inject",
  "agent.complete",
  "agent.run",
  "agent.run.mcp",
  "agent.run.session",
  "agent.run.project",
  "agent.run.project.write",
  "agent.run.tools",
  "agent.run.delegate",
  "agent.modelContext",
  "composer.transform",
  // One dismissible line in the composer's placeholder layer. A grant here can
  // put text into a draft the user may send, so it sits with the draft writer
  // (`composer.transform`) rather than with the display-only grants.
  "composer.suggest",
  "agent.extension",
  "agent.expert",
  // Renderer slots (`docs/plugin-plan/ui/`): the entry module loads into the
  // host renderer's own document, so the surface it can touch is the
  // renderer itself. One umbrella permission, like `agent.extension`.
  "renderer.extension",
  "provider.register",
  "provider.oauth",
  "desktop.control",
  "models.list",
  "project.create",
  "session.read",
  "session.artifacts.read",
  "session.artifacts.preview",
  "session.observe",
  "session.import",
  "session.read.own",
  "session.update.own",
  "session.delete.own",
  // The `.all` family (ADR 0339): the same three verbs over every live session,
  // including the user's own conversations. A separate grant rather than a
  // wider `.own`, so an existing install never silently gains reach. `all` wins
  // when a manifest declares both.
  "session.read.all",
  "session.update.all",
  "session.delete.all",
  "session.autoTitle",
  // Read-only usage facts (pi.usage.listTurns):
  // completed-turn counters and session titles, never message bodies.
  "usage.read",
  // Install-time escape hatch from the net.domains allowlist (issue #1201):
  // user-typed endpoints, e.g. a self-hosted server, that no manifest written
  // ahead of time can name. Enforced by net-policy's grant-aware checks.
  "net.fetch",
  "net.anyHost",
  "shell.openExternal",
  "mcp.server.local",
  "mcp.server.remote",
  "background.service",
  "bus.publish",
  "bus.subscribe",
  "browser.cdp",
  // Background device access. `ui.microphone` stays panel-scoped: these two are
  // what a service may use with no page open.
  "audio.capture.background",
  "audio.playback.background",
  "speech.adapter.register",
  "keyboard.globalShortcut",
  "net.websocket",
] as const;

export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number];

export function validateManifest(raw: unknown): {
  ok: boolean;
  manifest?: PluginManifest;
  error?: string;
} {
  if (!raw || typeof raw !== "object") {
    return { ok: false, error: "manifest must be an object" };
  }
  const m = raw as Partial<PluginManifest>;
  if (typeof m.id !== "string" || !m.id) {
    return { ok: false, error: "manifest.id is required" };
  }
  // The id names the plugin's install and data directories and its browser
  // session partition, which map any other character to `_`; only these
  // characters keep two plugins apart (the host enforces the same rule).
  if (!/^[A-Za-z0-9._-]+$/.test(m.id) || m.id === "." || m.id === "..") {
    return {
      ok: false,
      error: "manifest.id may only contain letters, digits, '.', '-' and '_'",
    };
  }
  // Windows drops a trailing `.` and maps device names to devices, so such
  // ids cannot name a directory of their own.
  if (m.id.endsWith(".")) {
    return { ok: false, error: "manifest.id must not end with '.'" };
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(m.id)) {
    return { ok: false, error: "manifest.id must not start with a Windows device name" };
  }
  if (typeof m.name !== "string" || !m.name) {
    return { ok: false, error: "manifest.name is required" };
  }
  if (typeof m.version !== "string" || !m.version) {
    return { ok: false, error: "manifest.version is required" };
  }
  if (typeof m.main !== "string" || !m.main) {
    return { ok: false, error: "manifest.main is required" };
  }
  const mainError = relativePathError(m.main, "manifest.main");
  if (mainError) return { ok: false, error: mainError };
  const rendererError = manifestRendererError(m);
  if (rendererError) return { ok: false, error: rendererError };
  if (typeof m.schemaVersion !== "number") {
    return { ok: false, error: "manifest.schemaVersion is required" };
  }
  if (m.enabledByDefault !== undefined && typeof m.enabledByDefault !== "boolean") {
    return { ok: false, error: "manifest.enabledByDefault must be a boolean" };
  }
  const authorError = manifestAuthorError(m.author);
  if (authorError) return { ok: false, error: authorError };
  for (const field of ["homepage", "repository"] as const) {
    const value = (m as Record<string, unknown>)[field];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      return { ok: false, error: `manifest.${field} must be a non-empty string` };
    }
  }
  const i18nError = manifestI18nError((m as Record<string, unknown>).i18n);
  if (i18nError) return { ok: false, error: i18nError };
  const ui = m.ui as
    | {
        title?: unknown;
        panel?: unknown;
        shape?: unknown;
        alwaysOnTop?: unknown;
        resizable?: unknown;
      }
    | null
    | undefined;
  if (ui !== undefined) {
    if (!ui || typeof ui !== "object" || Array.isArray(ui)) {
      return { ok: false, error: "manifest.ui must be an object" };
    }
    const titleError = localizedStringError(ui.title, "manifest.ui.title");
    if (titleError) return { ok: false, error: titleError };
    if (ui.panel !== undefined) {
      if (typeof ui.panel !== "string" || !ui.panel.trim()) {
        return { ok: false, error: "manifest.ui.panel must be a non-empty string" };
      }
      const panelError = relativePathError(ui.panel, "manifest.ui.panel");
      if (panelError) return { ok: false, error: panelError };
    }
    if (ui.shape !== undefined && ui.shape !== "panel" && ui.shape !== "widget") {
      return { ok: false, error: "manifest.ui.shape must be \"panel\" or \"widget\"" };
    }
    for (const key of ["alwaysOnTop", "resizable"] as const) {
      const value = ui[key];
      if (value !== undefined && typeof value !== "boolean") {
        return { ok: false, error: `manifest.ui.${key} must be a boolean` };
      }
    }
  }
  const contributesError = validateContributions(m.contributes);
  if (!contributesError) {
    const slotsError = validateUiSlots(m);
    if (slotsError) return { ok: false, error: slotsError };
  }
  if (m.contributes?.contextCards?.length && !(Array.isArray(m.permissions) && m.permissions.includes("ui.contextCards"))) {
    return { ok: false, error: "contributes.contextCards requires the ui.contextCards permission" };
  }
  for (const name of ["modelContext", "sessionContext"] as const) {
    const value = m.contributes?.[name];
    if (value === undefined) continue;
    if (value !== true) return { ok: false, error: `contributes.${name} must be true` };
    if (!Array.isArray(m.permissions) || !m.permissions.includes("agent.modelContext")) {
      return { ok: false, error: `contributes.${name} requires the agent.modelContext permission` };
    }
  }
  if (
    !contributesError &&
    (m.contributes?.agentExtensions?.length ?? 0) > 0 &&
    !(m.permissions ?? []).includes("agent.extension")
  ) {
    return { ok: false, error: "contributes.agentExtensions requires the agent.extension permission" };
  }
  if (!contributesError && m.contributes?.experts?.length && !(Array.isArray(m.permissions) && m.permissions.includes("agent.expert"))) {
    return { ok: false, error: "contributes.experts requires the agent.expert permission" };
  }
  if (
    !contributesError &&
    (m.contributes?.providers?.length ?? 0) > 0 &&
    !(m.permissions ?? []).includes("provider.register")
  ) {
    return { ok: false, error: "contributes.providers requires the provider.register permission" };
  }
  if (
    !contributesError &&
    (m.contributes?.providers ?? []).some((provider) => provider?.authKind === "oauth") &&
    !(m.permissions ?? []).includes("provider.oauth")
  ) {
    return { ok: false, error: "OAuth providers require the provider.oauth permission" };
  }
  if (
    !contributesError &&
    m.contributes?.windowAppearance !== undefined &&
    !(m.permissions ?? []).includes("ui.window.appearance")
  ) {
    return {
      ok: false,
      error: "contributes.windowAppearance requires the ui.window.appearance permission",
    };
  }
  if (
    !contributesError &&
    (m.contributes?.globalShortcuts?.length ?? 0) > 0 &&
    !(m.permissions ?? []).includes("keyboard.globalShortcut")
  ) {
    return {
      ok: false,
      error: "contributes.globalShortcuts requires the keyboard.globalShortcut permission",
    };
  }
  if (
    !contributesError &&
    (m.contributes?.composerTransforms?.length ?? 0) > 0 &&
    !(m.permissions ?? []).includes("composer.transform")
  ) {
    return {
      ok: false,
      error: "contributes.composerTransforms requires the composer.transform permission",
    };
  }
  if (contributesError) {
    return { ok: false, error: contributesError };
  }
  const net = m.net as { domains?: unknown } | null | undefined;
  if (net !== undefined) {
    if (!net || typeof net !== "object" || Array.isArray(net)) {
      return { ok: false, error: "manifest.net must be an object" };
    }
    const domains = parseNetDomains(net.domains);
    if (!domains.ok) {
      return { ok: false, error: `manifest.${domains.error}` };
    }
  }
  const fs = parseFsPolicy((m as { fs?: unknown }).fs);
  if (!fs.ok) {
    return { ok: false, error: `manifest.${fs.error}` };
  }
  // A scope nobody can use is an authoring slip worth catching at install
  // rather than at the first silently-refused call.
  const granted = new Set(resolveFsAccess(m).permissions);
  for (const mode of PLUGIN_FS_MODES) {
    if (fs.policy?.[mode] && !granted.has(`fs.${mode}`)) {
      return {
        ok: false,
        error: `manifest.fs.${mode} needs the fs.${mode} permission`,
      };
    }
  }
  return { ok: true, manifest: m as PluginManifest };
}

/**
 * Structural checks for the contribution shapes the host activates. Paths are
 * only checked for shape here; existence is verified by the host.
 */
export function validateContributions(
  contributes: PluginManifest["contributes"],
): string | undefined {
  if (contributes === undefined) return undefined;
  if (typeof contributes !== "object" || contributes === null || Array.isArray(contributes)) {
    return "manifest.contributes must be an object";
  }
  const cardsError = validateContextCardDeclarations(contributes.contextCards);
  if (cardsError) return cardsError;
  const expertsError = validateExpertContributions(contributes.experts);
  if (expertsError) return expertsError;

  if (contributes.sessionCollaborationSidebar !== undefined && contributes.sessionCollaborationSidebar !== true) {
    return "contributes.sessionCollaborationSidebar must be true when present";
  }
  const settings = contributes.settings ?? [];
  const settingKeys = new Set<string>();
  const commands = contributes.commands ?? [];
  if (!Array.isArray(commands)) return "contributes.commands must be an array";
  const commandIds = new Set<string>();
  for (const command of commands) {
    if (!command || typeof command !== "object") {
      return "contributes.commands entries must be objects";
    }
    if (typeof command.id !== "string" || !command.id.trim()) {
      return "contributes.commands entries need an id";
    }
    if (typeof command.title !== "string" || !command.title.trim()) {
      return `command "${command.id}" requires a title`;
    }
    if (commandIds.has(command.id)) return `duplicate command id "${command.id}"`;
    commandIds.add(command.id);
  }
  const shortcuts = contributes.globalShortcuts ?? [];
  if (!Array.isArray(shortcuts)) return "contributes.globalShortcuts must be an array";
  if (shortcuts.length > MAX_GLOBAL_SHORTCUTS_PER_PLUGIN) {
    return `contributes.globalShortcuts is limited to ${MAX_GLOBAL_SHORTCUTS_PER_PLUGIN} entries`;
  }
  const shortcutIds = new Set<string>();
  for (const shortcut of shortcuts) {
    if (!shortcut || typeof shortcut !== "object") {
      return "contributes.globalShortcuts entries must be objects";
    }
    if (
      typeof shortcut.id !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(shortcut.id)
    ) {
      return "contributes.globalShortcuts entries need an id matching [a-zA-Z][a-zA-Z0-9._-]{0,63}";
    }
    if (shortcutIds.has(shortcut.id)) {
      return `duplicate global shortcut id "${shortcut.id}"`;
    }
    shortcutIds.add(shortcut.id);
    if (typeof shortcut.command !== "string" || !shortcut.command.trim()) {
      return `global shortcut "${shortcut.id}" requires a command`;
    }
    // A shortcut may only reach its own plugin's commands, so the command has
    // to exist here rather than be resolved later against the whole registry.
    if (!commandIds.has(shortcut.command)) {
      return `global shortcut "${shortcut.id}" references an undeclared command`;
    }
    if (shortcut.default !== undefined && !isValidShortcutShape(shortcut.default)) {
      return `global shortcut "${shortcut.id}" has an invalid default`;
    }
  }
  const composerTransforms = contributes.composerTransforms ?? [];
  if (!Array.isArray(composerTransforms)) {
    return "contributes.composerTransforms must be an array";
  }
  const transformIds = new Set<string>();
  for (const transform of composerTransforms) {
    if (!transform || typeof transform !== "object" || Array.isArray(transform)) {
      return "contributes.composerTransforms entries must be objects";
    }
    if (
      typeof transform.id !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(transform.id)
    ) {
      return "composer transform id is missing or invalid";
    }
    if (transformIds.has(transform.id)) {
      return `duplicate composer transform id "${transform.id}"`;
    }
    transformIds.add(transform.id);
    if (transform.title === undefined) {
      return `composer transform "${transform.id}" requires a title`;
    }
    const titleError = localizedStringError(
      transform.title,
      `composer transform "${transform.id}" title`,
    );
    if (titleError) return titleError;
    if (typeof transform.title === "string" && !transform.title.trim()) {
      return `composer transform "${transform.id}" title must not be empty`;
    }
    const undoTitleError = localizedStringError(
      transform.undoTitle,
      `composer transform "${transform.id}" undoTitle`,
    );
    if (undoTitleError) return undoTitleError;
    if (typeof transform.undoTitle === "string" && !transform.undoTitle.trim()) {
      return `composer transform "${transform.id}" undoTitle must not be empty`;
    }
  }
  for (const setting of settings) {
    if (!setting || typeof setting !== "object") {
      return "contributes.settings entries must be objects";
    }
    if (
      typeof setting.key !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(setting.key)
    ) {
      return "contributes.settings key must match [a-zA-Z][a-zA-Z0-9._-]{0,63}";
    }
    if (settingKeys.has(setting.key)) {
      return `duplicate setting key "${setting.key}"`;
    }
    settingKeys.add(setting.key);
    if (typeof setting.title !== "string" || !setting.title.trim()) {
      return `setting "${setting.key}" requires a title`;
    }
    if (
      setting.type !== "string" &&
      setting.type !== "number" &&
      setting.type !== "boolean" &&
      setting.type !== "select" &&
      setting.type !== "json" &&
      setting.type !== "shortcut"
    ) {
      return `setting "${setting.key}" has an unsupported type`;
    }
    if (setting.secret === true) {
      return `setting "${setting.key}" cannot be secret in this release`;
    }
    if (setting.type === "shortcut") {
      if (setting.scope !== undefined && setting.scope !== "plugin") {
        return `setting "${setting.key}" only supports the plugin shortcut scope`;
      }
      if (typeof setting.command !== "string" || !setting.command.trim()) {
        return `shortcut setting "${setting.key}" requires a command`;
      }
      if (!commandIds.has(setting.command)) {
        return `shortcut setting "${setting.key}" references an undeclared command`;
      }
      if (setting.default !== undefined && !isValidShortcutShape(setting.default)) {
        return `shortcut setting "${setting.key}" has an invalid default`;
      }
    }
    if (setting.type === "select") {
      if (!Array.isArray(setting.enum) || setting.enum.length === 0) {
        return `select setting "${setting.key}" requires enum options`;
      }
      for (const option of setting.enum) {
        if (
          !option ||
          typeof option !== "object" ||
          typeof option.label !== "string" ||
          !["string", "number", "boolean"].includes(typeof option.value)
        ) {
          return `select setting "${setting.key}" has an invalid enum option`;
        }
      }
    }
  }

  for (const entry of contributes.skills ?? []) {
    const path = typeof entry === "string" ? entry : entry?.path;
    if (typeof path !== "string" || !path.trim()) {
      return "contributes.skills entries need a path";
    }
    const pathError = relativePathError(path, "contributes.skills path");
    if (pathError) return pathError;
  }

  const agentError = validateAgentContributions(contributes.agentExtensions ?? [], contributes.contextStrategies, relativePathError);
  if (agentError) return agentError;

  const declaredProviders = contributes.providers ?? [];
  if (!Array.isArray(declaredProviders)) return "contributes.providers must be an array";
  const providerIds = new Set<string>();
  for (const provider of declaredProviders) {
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) {
      return "contributes.providers entries must be objects";
    }
    if (typeof provider.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(provider.id)) {
      return "provider declaration id is missing or invalid";
    }
    if (providerIds.has(provider.id)) {
      return `duplicate provider declaration id "${provider.id}"`;
    }
    providerIds.add(provider.id);
    if (typeof provider.name !== "string" || !provider.name.trim()) {
      return `provider "${provider.id}" requires a name`;
    }
    const categoryError = localizedStringError(
      provider.category,
      `provider "${provider.id}" category`,
    );
    if (categoryError) return categoryError;
    if (typeof provider.category === "string") {
      if (!provider.category.trim()) {
        return `provider "${provider.id}" category must not be empty`;
      }
      if (provider.category.length > 128) {
        return `provider "${provider.id}" category must be at most 128 characters`;
      }
    } else if (provider.category) {
      for (const locale of ["en", "zh-CN"] as const) {
        if (provider.category[locale].length > 128) {
          return `provider "${provider.id}" category.${locale} must be at most 128 characters`;
        }
      }
    }
    const descriptionError = localizedStringError(
      provider.description,
      `provider "${provider.id}" description`,
    );
    if (descriptionError) return descriptionError;
    if (typeof provider.description === "string") {
      if (!provider.description.trim()) {
        return `provider "${provider.id}" description must not be empty`;
      }
      if (provider.description.length > 280) {
        return `provider "${provider.id}" description must be at most 280 characters`;
      }
    } else if (provider.description) {
      for (const locale of ["en", "zh-CN"] as const) {
        if (provider.description[locale].length > 280) {
          return `provider "${provider.id}" description.${locale} must be at most 280 characters`;
        }
      }
    }
    if (
      provider.vendorKey !== undefined &&
      (typeof provider.vendorKey !== "string" || !provider.vendorKey.trim())
    ) {
      return `provider "${provider.id}" vendorKey must be a non-empty string`;
    }
    if (provider.baseUrl !== undefined) {
      if (typeof provider.baseUrl !== "string") {
        return `provider "${provider.id}" baseUrl must be a string`;
      }
      // The runtime reaches this endpoint, so only an absolute http(s) URL
      // may be declared.
      if (!(provider.baseUrl.startsWith("http://") || provider.baseUrl.startsWith("https://"))) {
        return `provider "${provider.id}" baseUrl must be an http(s) URL`;
      }
    }
    if (provider.apiStyle !== undefined) {
      if (typeof provider.apiStyle !== "string") {
        return `provider "${provider.id}" apiStyle must be a string`;
      }
      if (!(PLUGIN_PROVIDER_API_STYLES as readonly string[]).includes(provider.apiStyle)) {
        return `provider "${provider.id}" has unsupported apiStyle ${provider.apiStyle}`;
      }
    }
    if (provider.authKind !== undefined) {
      if (typeof provider.authKind !== "string") {
        return `provider "${provider.id}" authKind must be a string`;
      }
      if (!(PLUGIN_PROVIDER_AUTH_KINDS as readonly string[]).includes(provider.authKind)) {
        return `provider "${provider.id}" has unsupported authKind ${provider.authKind}`;
      }
    }
    const oauth = (provider as { oauth?: unknown }).oauth;
    if (oauth !== undefined) {
      if (provider.authKind !== "oauth") {
        return `provider "${provider.id}" oauth metadata requires authKind "oauth"`;
      }
      if (!oauth || typeof oauth !== "object" || Array.isArray(oauth)) {
        return `provider "${provider.id}" oauth must be an object`;
      }
      const oauthMetadata = oauth as { loginLabel?: unknown; isSubscription?: unknown };
      const unsupportedOAuthField = Object.keys(oauthMetadata).find(
        (key) => key !== "loginLabel" && key !== "isSubscription",
      );
      if (unsupportedOAuthField) {
        return `provider "${provider.id}" oauth has unsupported field ${unsupportedOAuthField}`;
      }
      if (
        oauthMetadata.loginLabel !== undefined &&
        (typeof oauthMetadata.loginLabel !== "string" ||
          !oauthMetadata.loginLabel.trim() ||
          oauthMetadata.loginLabel.length > 128)
      ) {
        return `provider "${provider.id}" oauth.loginLabel must be a non-empty string of at most 128 characters`;
      }
      if (
        oauthMetadata.isSubscription !== undefined &&
        typeof oauthMetadata.isSubscription !== "boolean"
      ) {
        return `provider "${provider.id}" oauth.isSubscription must be a boolean`;
      }
    }
    if (provider.authKind === "oauth" && !provider.baseUrl) {
      return `provider "${provider.id}" requires baseUrl for OAuth`;
    }
    if (!Array.isArray(provider.models)) {
      return `provider "${provider.id}" requires models`;
    }
    if (provider.models.length > MAX_PLUGIN_PROVIDER_MODELS) {
      return `provider "${provider.id}" declares at most ${MAX_PLUGIN_PROVIDER_MODELS} models`;
    }
    if (
      provider.models.length === 0 &&
      ((provider.authKind ?? "api_key") !== "api_key" || !provider.baseUrl)
    ) {
      return `provider "${provider.id}" may omit models only for an API-key provider with a baseUrl`;
    }
    const modelIds = new Set<string>();
    for (const model of provider.models) {
      if (!model || typeof model !== "object" || Array.isArray(model)) {
        return `provider "${provider.id}" model entries must be objects`;
      }
      const modelId = typeof model.id === "string" ? model.id.trim() : "";
      if (!modelId || modelId.length > 256) {
        return `provider "${provider.id}" has a model without a valid id`;
      }
      if (modelIds.has(modelId)) {
        return `provider "${provider.id}" declares model ${modelId} twice`;
      }
      modelIds.add(modelId);
      if (model.name !== undefined && (typeof model.name !== "string" || !model.name.trim())) {
        return `provider "${provider.id}" model ${modelId} name must be a non-empty string`;
      }
      for (const field of ["contextWindow", "maxTokens"] as const) {
        const value = model[field];
        if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
          return `provider "${provider.id}" model ${modelId} ${field} must be a positive integer`;
        }
      }
      if (model.supportsImages !== undefined && typeof model.supportsImages !== "boolean") {
        return `provider "${provider.id}" model ${modelId} supportsImages must be a boolean`;
      }
      if (
        model.thinkingLevels !== undefined &&
        (!Array.isArray(model.thinkingLevels) || model.thinkingLevels.some((level) => typeof level !== "string"))
      ) {
        return `provider "${provider.id}" model ${modelId} thinkingLevels must be an array of strings`;
      }
      if (model.defaultThinkingLevel !== undefined && typeof model.defaultThinkingLevel !== "string") {
        return `provider "${provider.id}" model ${modelId} defaultThinkingLevel must be a string`;
      }
      if (model.supportsReasoningEffort !== undefined && typeof model.supportsReasoningEffort !== "boolean") {
        return `provider "${provider.id}" model ${modelId} supportsReasoningEffort must be a boolean`;
      }
      if (
        model.allowEmptyThinkingSignature !== undefined &&
        typeof model.allowEmptyThinkingSignature !== "boolean"
      ) {
        return `provider "${provider.id}" model ${modelId} allowEmptyThinkingSignature must be a boolean`;
      }
    }
  }

  const themeIds = new Set<string>();
  for (const theme of contributes.themes ?? []) {
    if (!theme || typeof theme !== "object") return "contributes.themes entries must be objects";
    if (typeof theme.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(theme.id)) {
      return "contributes.themes id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}";
    }
    if (themeIds.has(theme.id)) return `duplicate theme id "${theme.id}"`;
    themeIds.add(theme.id);
    if (typeof theme.path !== "string" || !theme.path.endsWith(".css")) {
      return `theme "${theme.id}" path must be a .css file`;
    }
    const pathError = relativePathError(theme.path, `theme "${theme.id}" path`);
    if (pathError) return pathError;
    if (theme.base !== undefined && theme.base !== "light" && theme.base !== "dark") {
      return `theme "${theme.id}" base must be "light" or "dark"`;
    }
    if (theme.assets !== undefined) {
      if (!Array.isArray(theme.assets)) {
        return `theme "${theme.id}" assets must be an array`;
      }
      const assetPaths = new Set<string>();
      for (const asset of theme.assets) {
        if (typeof asset !== "string" || !isThemeAssetPath(asset)) {
          return `theme "${theme.id}" asset must be a package-relative or absolute ${THEME_ASSET_EXTENSIONS.join(
            "/",
          )} path`;
        }
        // `bg.png` and `./bg.png` are one asset, so compare the normalized form.
        const normalized = normalizeThemeAssetPath(asset);
        if (assetPaths.has(normalized)) {
          return `theme "${theme.id}" declares "${asset}" twice`;
        }
        assetPaths.add(normalized);
      }
    }
    if (theme.variables !== undefined) {
      if (!Array.isArray(theme.variables)) return `theme "${theme.id}" variables must be an array`;
      const variables = new Set<string>();
      for (const variable of theme.variables) {
        if (!validatePluginThemeVariableDeclaration(variable)) {
          return `theme "${theme.id}" has an invalid variable declaration`;
        }
        if (variables.has(variable.name)) return `theme "${theme.id}" declares variable "${variable.name}" twice`;
        variables.add(variable.name);
      }
    }
  }

  const scenicThemes = contributes.scenicThemes;
  if (scenicThemes !== undefined) {
    if (!scenicThemes || typeof scenicThemes !== "object" || Array.isArray(scenicThemes)) return "contributes.scenicThemes must be an object";
    if (typeof scenicThemes.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(scenicThemes.id)) return "contributes.scenicThemes id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}";
    const localized = (value: unknown) => Boolean(value && typeof value === "object" && typeof (value as PluginLocalizedString).en === "string" && typeof (value as PluginLocalizedString)["zh-CN"] === "string");
    if (!localized(scenicThemes.label)) return "contributes.scenicThemes requires a localized label";
    if (!localized(scenicThemes.description)) return "contributes.scenicThemes requires a localized description";
    if (scenicThemes.keywords !== undefined && (!Array.isArray(scenicThemes.keywords) || !scenicThemes.keywords.every(localized))) return "contributes.scenicThemes keywords must be localized";
    if (scenicThemes.icon !== "palette") return "contributes.scenicThemes has an unsupported icon";
    if (!Array.isArray(scenicThemes.themes) || scenicThemes.themes.length < 1 || scenicThemes.themes.length > 12) return "contributes.scenicThemes themes must contain 1 to 12 cards";
    const themeIds = new Set<string>();
    for (const card of scenicThemes.themes) {
      if (!card || typeof card !== "object") return "contributes.scenicThemes theme cards must be objects";
      if (typeof card.themeId !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(card.themeId)) return "contributes.scenicThemes card themeId must be valid";
      if (themeIds.has(card.themeId)) return `contributes.scenicThemes duplicates themeId "${card.themeId}"`;
      themeIds.add(card.themeId);
      if (!localized(card.label)) return "contributes.scenicThemes card requires a localized label";
      if (!localized(card.description)) return "contributes.scenicThemes card requires a localized description";
      if (typeof card.previewAsset !== "string" || !isThemeAssetPath(card.previewAsset)) return "contributes.scenicThemes card previewAsset must be an image path";
    }
  }

  const windowAppearance = contributes.windowAppearance;
  if (windowAppearance !== undefined) {
    if (
      typeof windowAppearance !== "object" ||
      windowAppearance === null ||
      Array.isArray(windowAppearance)
    ) {
      return "contributes.windowAppearance must be an object";
    }
    const backgroundColor = windowAppearance.backgroundColor;
    const cornerRadius = windowAppearance.cornerRadius;
    if (
      cornerRadius !== undefined &&
      (typeof cornerRadius !== "number" || !Number.isInteger(cornerRadius) ||
        cornerRadius < 0 || cornerRadius > MAX_WINDOW_CORNER_RADIUS)
    ) {
      return `contributes.windowAppearance.cornerRadius must be an integer from 0 to ${MAX_WINDOW_CORNER_RADIUS}`;
    }
    if (backgroundColor !== undefined) {
      if (
        typeof backgroundColor !== "object" ||
        backgroundColor === null ||
        Array.isArray(backgroundColor)
      ) {
        return "contributes.windowAppearance.backgroundColor must be an object";
      }
      for (const key of ["light", "dark"] as const) {
        const value = backgroundColor[key];
        if (value === undefined) continue;
        if (typeof value !== "string" || !WINDOW_BACKGROUND_COLOR_PATTERN.test(value)) {
          return `contributes.windowAppearance.backgroundColor.${key} must be #rrggbb or #rrggbbaa`;
        }
      }
    }
  }

  const viewIds = new Set<string>();
  for (const view of contributes.views ?? []) {
    if (!view || typeof view !== "object") return "contributes.views entries must be objects";
    if (typeof view.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(view.id)) {
      return "contributes.views id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}";
    }
    if (viewIds.has(view.id)) return `duplicate view id "${view.id}"`;
    viewIds.add(view.id);
    if (view.title === undefined) return `view "${view.id}" requires a title`;
    const titleError = localizedStringError(view.title, `view "${view.id}" title`);
    if (titleError) return titleError;
    if (typeof view.title === "string" && !view.title.trim()) {
      return `view "${view.id}" requires a title`;
    }
    if (typeof view.entry !== "string" || !view.entry.trim()) {
      return `view "${view.id}" requires an entry`;
    }
    const entryError = relativePathError(view.entry, `view "${view.id}" entry`);
    if (entryError) return entryError;
    if (view.order !== undefined && !Number.isFinite(view.order)) {
      return `view "${view.id}" order must be a number`;
    }
    if (view.acceptsTranscriptSelection !== undefined && typeof view.acceptsTranscriptSelection !== "boolean") {
      return `view "${view.id}" acceptsTranscriptSelection must be a boolean`;
    }
    if (view.placement !== undefined && !(PLUGIN_VIEW_PLACEMENTS as readonly unknown[]).includes(view.placement)) {
      return `view "${view.id}" placement must be one of: ${PLUGIN_VIEW_PLACEMENTS.join(", ")}`;
    }
    if (view.layout !== undefined && !(PLUGIN_VIEW_LAYOUTS as readonly unknown[]).includes(view.layout)) {
      return `view "${view.id}" layout must be one of: ${PLUGIN_VIEW_LAYOUTS.join(", ")}`;
    }
    if (view.sidebarEntry !== undefined && typeof view.sidebarEntry !== "boolean") {
      return `view "${view.id}" sidebarEntry must be a boolean`;
    }
    if (view.placement === "sidebar" && (view.layout !== undefined || view.sidebarEntry !== undefined)) {
      return `view "${view.id}" layout and sidebarEntry require workPanel placement`;
    }
    if (view.dockTarget !== undefined) {
      if (view.placement !== "sidebar") {
        return `view "${view.id}" dockTarget is only supported in the sidebar`;
      }
      if (
        typeof view.dockTarget !== "string" ||
        !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(view.dockTarget)
      ) {
        return `view "${view.id}" dockTarget must be a valid view id of this plugin`;
      }
      if (view.dockTarget === view.id) {
        return `view "${view.id}" dockTarget cannot point to itself`;
      }
    }
    if (view.scope !== undefined && !(PLUGIN_VIEW_SCOPES as readonly unknown[]).includes(view.scope)) {
      return `view "${view.id}" scope must be one of: ${PLUGIN_VIEW_SCOPES.join(", ")}`;
    }
    // A sidebar page is not in the transcript's "send selection" menu.
    if (view.placement === "sidebar" && view.acceptsTranscriptSelection === true) {
      return `view "${view.id}" cannot accept transcript selection in the sidebar`;
    }
    // `icon` is intentionally unchecked: an unknown token degrades to a letter
    // tile, so rejecting one would break a plugin over a cosmetic detail.
  }

  const sessionSourceIds = new Set<string>();
  for (const source of contributes.sessionSources ?? []) {
    if (!source || typeof source !== "object") {
      return "contributes.sessionSources entries must be objects";
    }
    if (
      typeof source.id !== "string" ||
      !/^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/.test(source.id)
    ) {
      return "session source id must match [a-zA-Z][a-zA-Z0-9._-]{0,63}";
    }
    if (sessionSourceIds.has(source.id)) {
      return `duplicate session source id "${source.id}"`;
    }
    sessionSourceIds.add(source.id);
    const labelError = localizedStringError(source.label, `session source "${source.id}" label`);
    if (labelError) return labelError;
    if (typeof source.label === "string" && !source.label.trim()) {
      return `session source "${source.id}" label must not be empty`;
    }
  }

  const serverIds = new Set<string>();
  for (const server of contributes.mcpServers ?? []) {
    const result = validateMcpServer(server);
    if (!result.ok) return result.error;
    if (serverIds.has(result.server.id)) return `duplicate mcp server id "${result.server.id}"`;
    serverIds.add(result.server.id);
  }

  const serviceIds = new Set<string>();
  for (const service of contributes.services ?? []) {
    if (!service || typeof service !== "object") {
      return "contributes.services entries must be objects";
    }
    if (typeof service.id !== "string" || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(service.id)) {
      return "contributes.services id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}";
    }
    if (serviceIds.has(service.id)) return `duplicate service id "${service.id}"`;
    serviceIds.add(service.id);
  }

  const bus = contributes.bus;
  if (bus !== undefined) {
    if (typeof bus !== "object" || bus === null || Array.isArray(bus)) {
      return "contributes.bus must be an object";
    }
    for (const topic of bus.publish ?? []) {
      if (typeof topic !== "string" || !isValidBusTopic(topic)) {
        return `contributes.bus.publish topic "${String(topic)}" is not a valid topic`;
      }
    }
    for (const pattern of bus.subscribe ?? []) {
      if (typeof pattern !== "string" || !isValidBusTopicPattern(pattern)) {
        return `contributes.bus.subscribe pattern "${String(pattern)}" is not valid`;
      }
    }
  }

  return undefined;
}

function isValidShortcutShape(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const parts = value.split("+").filter(Boolean);
  if (parts.length < 2 && !/^F(?:[1-9]|1[0-2])$/i.test(value)) return false;
  const key = parts.at(-1) ?? "";
  if (!/^(?:[a-z]|[0-9]|F(?:[1-9]|1[0-2]))$/i.test(key) &&
      !/^(?:Enter|Space|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right)|Comma|Period|Equal|Minus|Slash|Backslash|Semicolon|Quote|Bracket(?:Left|Right)|Backquote)$/.test(key)) {
    return false;
  }
  return parts.slice(0, -1).every((part) => ["Mod", "Ctrl", "Alt", "Shift"].includes(part));
}

/**
 * Shape check for a label that may be plain or localized. A localized label
 * must carry both shipped locales: a half-translated title would silently fall
 * back at runtime and read as a plugin bug rather than a manifest one.
 */
function localizedStringError(value: unknown, field: string): string | undefined {
  if (value === undefined || typeof value === "string") return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return `${field} must be a string or { en, "zh-CN" }`;
  }
  const localized = value as Record<string, unknown>;
  for (const locale of ["en", "zh-CN"] as const) {
    const entry = localized[locale];
    if (typeof entry !== "string" || !entry.trim()) {
      return `${field}.${locale} is required for localized titles`;
    }
  }
  return undefined;
}

function manifestAuthorError(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    return value.trim() ? undefined : "manifest.author must not be empty";
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "manifest.author must be a string or { name, email?, url? }";
  }
  const author = value as Record<string, unknown>;
  if (typeof author.name !== "string" || !author.name.trim()) {
    return "manifest.author.name is required";
  }
  for (const field of ["email", "url"] as const) {
    if (author[field] !== undefined && typeof author[field] !== "string") {
      return `manifest.author.${field} must be a string`;
    }
  }
  return undefined;
}

/**
 * `manifest.i18n` is display metadata: locale id → the strings that locale
 * shows. Shape errors are refused because a malformed block would silently
 * leave the shell on the author's own language with no way to tell why; a
 * locale or field a plugin does not translate is fine and falls back.
 */
function manifestI18nError(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return "manifest.i18n must be an object of locale → { name?, description?, safetyNotes? }";
  }
  for (const [locale, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return `manifest.i18n.${locale} must be an object`;
    }
    for (const field of ["name", "description", "safetyNotes"] as const) {
      const text = (entry as Record<string, unknown>)[field];
      if (text !== undefined && typeof text !== "string") {
        return `manifest.i18n.${locale}.${field} must be a string`;
      }
    }
  }
  return undefined;
}

/** Upper bounds for the renderer-slot declarations one plugin may carry. */
export const MAX_RENDERER_ACTIONS_PER_PLUGIN = 16;
export const MAX_RENDERER_CALL_METHODS_PER_PLUGIN = 32;

/**
 * `manifest.renderer` and its two whitelists. The entry is a relative
 * `.js`/`.mjs` module, the whitelists are bounded arrays of non-empty strings
 * that mean nothing without the entry, and any of it requires the
 * `renderer.extension` permission. Unknown action words are accepted here so a
 * manifest written for a newer host still loads; dispatch refuses them.
 */
function manifestRendererError(m: Partial<PluginManifest>): string | undefined {
  for (const [field, max] of [
    ["rendererActions", MAX_RENDERER_ACTIONS_PER_PLUGIN],
    ["rendererCallMethods", MAX_RENDERER_CALL_METHODS_PER_PLUGIN],
  ] as const) {
    const value: unknown = m[field];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
      return `manifest.${field} must be an array of non-empty strings`;
    }
    if (value.length > max) return `manifest.${field} allows at most ${max} entries`;
  }
  const declaresWhitelist = Boolean(m.rendererActions?.length || m.rendererCallMethods?.length);
  if (m.renderer === undefined && !declaresWhitelist) return undefined;
  if (!m.permissions?.includes("renderer.extension")) {
    return "renderer modules require the renderer.extension permission";
  }
  if (m.renderer === undefined) return "renderer whitelists require manifest.renderer";
  if (typeof m.renderer !== "string" || !m.renderer.trim()) {
    return "manifest.renderer must be a non-empty string";
  }
  const pathError = relativePathError(m.renderer, "manifest.renderer");
  if (pathError) return pathError;
  if (!/\.m?js$/.test(m.renderer)) return "manifest.renderer must be a .js or .mjs module";
  return undefined;
}

function relativePathError(value: string, field: string): string | undefined {
  if (/^[a-zA-Z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("\\")) {
    return `${field} must not be an absolute path`;
  }
  if (value.split(/[\\/]/).includes("..")) {
    return `${field} must not contain ".."`;
  }
  return undefined;
}

/** Forced tool name prefix for plugin tools exposed to the agent. */
export function pluginToolName(pluginId: string, toolName: string): string {
  const safePlugin = pluginId.replace(/[^a-zA-Z0-9_]/g, "_");
  const safeTool = toolName.replace(/[^a-zA-Z0-9_]/g, "_");
  return `plugin_${safePlugin}_${safeTool}`;
}

/** Local tool key for a tool discovered on a plugin-declared MCP server. */
export function pluginMcpToolKey(serverId: string, toolName: string): string {
  return `${serverId}_${toolName}`;
}

/**
 * Forced tool name prefix for a tool on an MCP server the user configured
 * themselves. `mcp_` rather than `plugin_` keeps the two provenances legible in
 * the timeline and in audit records: one came from installed code, the other
 * from a command the user typed.
 */
export function userMcpToolName(serverId: string, toolName: string): string {
  const safeServer = serverId.replace(/[^a-zA-Z0-9_]/g, "_");
  const safeTool = toolName.replace(/[^a-zA-Z0-9_]/g, "_");
  return `mcp_${safeServer}_${safeTool}`;
}

/** Stable, globally unique id for a skill contributed by a plugin. */
export function pluginSkillId(pluginId: string, skillId: string): string {
  return `${pluginId}/${skillId}`;
}

/** Stable, globally unique id for a theme contributed by a plugin. */
export function pluginThemeId(pluginId: string, themeId: string): string {
  return `plugin:${pluginId}:${themeId}`;
}

export {
  parseSkillFrontmatter,
  skillIdFromPath,
  type ParsedSkillDoc,
} from "./skills.js";
export {
  decodeCssEscapes,
  findThemeCssUrlReferences,
  isExternalThemeAssetPath,
  isThemeAssetPath,
  maskNonCodeCss,
  normalizeThemeAssetPath,
  sanitizeThemeCss,
  themeAssetUrl,
  THEME_ASSET_EXTENSIONS,
  THEME_ASSET_MAX_BYTES,
  THEME_ASSET_SCHEME,
  THEME_CSS_MAX_BYTES,
  type ThemeCssAssetResolver,
  type ThemeCssResult,
  type ThemeCssUrlReference,
} from "./theme-css.js";
export {
  formatPluginThemeVariables,
  isPluginThemeVariableName,
  normalizePluginThemeVariableValues,
  validatePluginThemeVariableDeclaration,
  validatePluginThemeVariables,
  type PluginThemeVariableContrib,
  type PluginThemeVariableValues,
} from "./theme-variables.js";
export {
  busTopicAllowed,
  isValidBusTopic,
  isValidBusTopicPattern,
  matchesBusTopic,
  BUS_TOPIC_MAX_LENGTH,
  BUS_TOPIC_MAX_SEGMENTS,
} from "./bus-topics.js";
export {
  isLoopbackHost,
  resolveMcpRefs,
  validateMcpServer,
  MCP_ENV_KEY,
  MCP_HEADER_KEY,
  MCP_SERVER_ID,
  type McpRefResolution,
  type McpValidationResult,
} from "./mcp-config.js";
export {
  isLocalNetDomain,
  isMetadataNetHost,
  isNetHostAllowed,
  isNetSocketUrlAllowedWithGrant,
  isNetUrlAllowed,
  isNetUrlAllowedWithGrant,
  parseNetDomains,
  type PluginNetDomain,
  type PluginNetEgressGrant,
} from "./net-policy.js";
export {
  fsGlobIgnoresCase,
  isDeniedFsPath,
  isFsPathInScope,
  isWholeTreePattern,
  matchFsGlob,
  normalizeFsPath,
  parseFsPolicy,
  resolveFsAccess,
  FS_DENY_DIR_SEGMENTS,
  FS_DENY_FILE_PATTERNS,
  LEGACY_FS_PERMISSIONS,
  PLUGIN_FS_LIST_MAX_ENTRIES,
  PLUGIN_FS_MODES,
  type MatchFsGlobOptions,
  type PluginFsMode,
  type PluginFsPolicy,
  type PluginFsRoot,
  type PluginFsRule,
  type ResolvedFsAccess,
} from "./fs-policy.js";

export * from "./renderer.js";

export {
  PLUGIN_COMPOSER_TRIGGERS,
  PLUGIN_TRIGGER_MAX_ITEMS,
  PLUGIN_TRIGGER_TIMEOUT_MS,
  PLUGIN_MARK_LABEL_MAX_CHARS,
  PLUGIN_TRIGGER_DETAIL_MAX_CHARS,
  PLUGIN_MARK_SEND_MAX_BYTES,
  PLUGIN_DRAFT_MAX_MARKS,
  PLUGIN_DRAFT_TEXT_MAX_BYTES,
  PLUGIN_DRAFT_MARK_CHAR,
  PLUGIN_ATTACHMENT_MAX_BYTES,
  PLUGIN_ATTACHMENTS_MAX,
  composerTriggerKey,
  type PluginComposerTrigger,
  type PluginTriggerQuery,
  type PluginTriggerItem,
  type PluginComposerTriggerRegistration,
  type PluginDraftMark,
  type PluginDraftSnapshot,
  type PluginDraftMarkInput,
  type PluginReadDraftPayload,
  type PluginReplaceDraftPayload,
  type PluginDraftWriteResult,
  type PluginAttachmentAddPayload,
  type PluginAttachmentRef,
  type PluginAttachment,
  type PluginAttachmentListPayload,
  type PluginDraftListener,
} from "./renderer-composer.js";
