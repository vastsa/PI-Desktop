import {
  ErrorCodes as SharedErrorCodes,
  SESSION_THINKING_LEVELS,
  defaultCommandShellForPlatform,
  isCommandShellId,
  normalizeMaxGlobalInstructionBytes,
  normalizeRadialMenuPreferences,
  radialMenuWriteError,
  normalizeSidebarModulePreferences,
  sidebarModulesWriteError,
  validateNetworkProxy,
  validateSpeechSettings,
  type CommandShellId,
  type ModelBinding,
  type SessionThinkingLevel,
} from "@pi-desktop/shared";
import {
  capabilitiesFromModelConfig,
  modelConfigWithBinding,
  type ModelConfig,
  visionFromModelConfig,
  type ThinkingCapabilities,
} from "@pi-desktop/agent-runtime";
import { resolveBindingLimits } from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import {
  catalogModelConfigFor,
  type ModelsDevCatalog,
} from "../models-dev-catalog";
import { normalizeRecentSessionsPreferences } from "../../../src/lib/sidebar-recent-sessions-settings.ts";

const ErrorCodes = {
  ...SharedErrorCodes,
  COMMAND_SHELL_INVALID: "COMMAND_SHELL_INVALID",
} as const;

export type RuntimeProvider = {
  id: string;
  name: string;
  vendorKey?: string;
  baseUrl?: string;
  modelId?: string;
  models?: ModelBinding[];
  defaultModelId?: string;
  apiKey?: string;
  authKind?: string;
  apiStyle?: string;
  /** Plugin-owned trusted agent key; no host secret is associated with it. */
  extensionAgentKey?: string;
  hasSecret?: boolean;
  hasOauth?: boolean;
  oauthAccountLabel?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  supportsVision?: boolean;
};

export type RuntimeSession = {
  providerId?: string;
  modelId?: string;
  thinkingLevel?: SessionThinkingLevel;
};

export type SessionCapabilityDefaults = {
  defaultProviderId?: string;
  defaultModelId?: string;
};

export type ProviderCatalogRuntimeDependencies = {
  getHost: () => HostProcess | null;
  modelsDevCatalog: ModelsDevCatalog;
};

export function createProviderCatalogRuntime({
  getHost,
  modelsDevCatalog,
}: ProviderCatalogRuntimeDependencies) {
  const bindingForModel = (
    provider: Pick<RuntimeProvider, "models">,
    modelId: string,
  ): ModelBinding | undefined =>
    provider.models?.find((binding) =>
      binding.id.trim().toLowerCase() === modelId.trim().toLowerCase(),
    );

  const modelsDevModelFor = (provider: RuntimeProvider, modelId: string) =>
    modelsDevCatalog.findModel({
      providerId: provider.id,
      vendorKey: provider.vendorKey,
      baseUrl: provider.baseUrl,
      modelId,
    });

  /**
   * Apply the exact provider/model binding before exposing a model to a
   * subagent. The catalog supplies the baseline, but an explicit binding owns
   * the effective thinking capability for the endpoint.
   */
  const effectiveSubagentModelConfig = (
    provider: RuntimeProvider,
    modelId: string,
    catalogModelConfig?: ModelConfig,
  ) => {
    modelsDevCatalog.configureAccount(provider);
    const modelConfig = modelsDevCatalog.modelConfigFor({
      providerId: provider.id, vendorKey: provider.vendorKey, baseUrl: provider.baseUrl, modelId,
    }, catalogModelConfig);
    const effectiveModelConfig = modelConfigWithBinding(
      modelConfig,
      bindingForModel(provider, modelId),
    );
    return {
      modelConfig: effectiveModelConfig,
      capabilities: capabilitiesFromModelConfig(effectiveModelConfig),
    };
  };

  const enrichProvider = <T extends RuntimeProvider>(
    provider: T,
    selectedModelId?: string,
  ): T & ThinkingCapabilities & { supportsVision: boolean } => {
    const modelId =
      selectedModelId ||
      provider.modelId ||
      provider.models?.[0]?.id ||
      provider.defaultModelId ||
      "";
    modelsDevCatalog.configureAccount(provider);
    const catalogConfig = catalogModelConfigFor(modelsDevCatalog, {
      providerId: provider.id, vendorKey: provider.vendorKey, baseUrl: provider.baseUrl, modelId,
    });
    const modelConfig = modelConfigWithBinding(
      catalogConfig,
      bindingForModel(provider, modelId),
    );
    const models = provider.models?.map((binding) => {
      const catalogConfig = catalogModelConfigFor(modelsDevCatalog, {
        providerId: provider.id, vendorKey: provider.vendorKey, baseUrl: provider.baseUrl, modelId: binding.id,
      });
      // A user-pinned window/cap is never replaced by the published number
      // (spec §9.1, issue #1176); an inherited one keeps following the catalog.
      const limits = resolveBindingLimits(catalogConfig, binding);
      return {
        ...binding,
        contextWindow: limits.binding.contextWindow ?? limits.catalogConfig.contextWindow,
        maxTokens: limits.binding.maxTokens ?? limits.catalogConfig.maxTokens,
        maxTokensSource: binding.maxTokensSource ?? "user" as const,
      };
    });
    return {
      ...provider,
      ...(models ? { models } : {}),
      ...(modelConfig.source !== "generic"
        ? {
            contextWindow: modelConfig.contextWindow,
            maxOutputTokens: modelConfig.maxTokens,
          }
        : {}),
      ...capabilitiesFromModelConfig(modelConfig),
      supportsVision: visionFromModelConfig(modelConfig),
    };
  };

  const normalizeThinkingLevel = (value: unknown): SessionThinkingLevel =>
    typeof value === "string" &&
    (SESSION_THINKING_LEVELS as readonly string[]).includes(value)
      ? (value as SessionThinkingLevel)
      : "off";

  // A font stack is free text; only a string can be applied, so anything else
  // (a hand-edited or older settings file) reads as the built-in stack.
  const normalizeFontStack = (value: unknown): string | undefined =>
    typeof value === "string" ? value : undefined;

  const normalizeSettings = <T>(
    settings: T,
  ): T & { defaultCommandShell: CommandShellId } => {
    const value = (
      settings && typeof settings === "object" ? settings : {}
    ) as T & { defaultCommandShell?: unknown; radialMenu?: unknown };
    return {
      ...(value as T),
      backgroundJobContinuationEnabled: (value as T & { backgroundJobContinuationEnabled?: unknown }).backgroundJobContinuationEnabled === true,
      infiniteProviderRetry: (value as T & { infiniteProviderRetry?: unknown })
        .infiniteProviderRetry === true,
      keepAwakeWhileRunning: (value as T & { keepAwakeWhileRunning?: unknown })
        .keepAwakeWhileRunning === true,
      scheduledTasksEnabled: (value as T & { scheduledTasksEnabled?: unknown })
        .scheduledTasksEnabled !== false,
      jevEnabled: (value as T & { jevEnabled?: unknown }).jevEnabled === true,
      codemodeEnabled: (value as T & { codemodeEnabled?: unknown }).codemodeEnabled === true,
      transcriptDisplayMode:
        (value as T & { transcriptDisplayMode?: unknown }).transcriptDisplayMode === "flat" ||
        (value as T & { transcriptDisplayMode?: unknown }).transcriptDisplayMode === "command-first" ||
        (value as T & { transcriptDisplayMode?: unknown }).transcriptDisplayMode === "fully-folded"
          ? (value as T & { transcriptDisplayMode?: unknown }).transcriptDisplayMode
          : "fully-folded",
      autoCollapseSettledGroups:
        (value as T & { autoCollapseSettledGroups?: unknown }).autoCollapseSettledGroups !== false,
      autoCollapseThinking:
        (value as T & { autoCollapseThinking?: unknown }).autoCollapseThinking !== false,
      sessionContextDefaultOpen: (value as T & { sessionContextDefaultOpen?: unknown }).sessionContextDefaultOpen !== false,
      // Sidebar Recent-sessions preferences (#2714, #2706 / #2811). The same
      // shared rule the renderer reads with, so an unusable value falls back to
      // the shipped default instead of failing the whole settings read.
      ...normalizeRecentSessionsPreferences(value),
      maxGlobalInstructionBytes: normalizeMaxGlobalInstructionBytes(
        (value as T & { maxGlobalInstructionBytes?: unknown }).maxGlobalInstructionBytes,
      ),
      radialMenu: normalizeRadialMenuPreferences(value.radialMenu),
      ...(Object.prototype.hasOwnProperty.call(value, "sidebarModules")
        ? {
            sidebarModules: normalizeSidebarModulePreferences(
              (value as T & { sidebarModules?: unknown }).sidebarModules,
            ),
          }
        : {}),
      codeFontFamily: normalizeFontStack(
        (value as T & { codeFontFamily?: unknown }).codeFontFamily,
      ),
      defaultCommandShell: isCommandShellId(value.defaultCommandShell)
        ? value.defaultCommandShell
        : defaultCommandShellForPlatform(process.platform),
    } as T & { defaultCommandShell: CommandShellId };
  };

  const validateSettingsWrite = <T>(settings: T): T => {
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      return settings;
    }
    const value = settings as T & {
      defaultCommandShell?: unknown;
      maxGlobalInstructionBytes?: unknown;
      infiniteProviderRetry?: unknown;
      backgroundJobContinuationEnabled?: unknown;
      keepAwakeWhileRunning?: unknown;
      scheduledTasksEnabled?: unknown;
      jevEnabled?: unknown;
      codemodeEnabled?: unknown;
      updatePreference?: unknown;
      updateChannel?: unknown;
      lastNotifiedUpdateVersion?: unknown;
      networkProxy?: unknown;
      macosWindowTranslucency?: unknown;
      startupAnimation?: unknown;
      transcriptDisplayMode?: unknown;
      radialMenu?: unknown;
      autoCollapseSettledGroups?: unknown;
      autoCollapseThinking?: unknown;
      sessionContextDefaultOpen?: unknown;
      codeFontFamily?: unknown;
    };
    if (
      Object.prototype.hasOwnProperty.call(value, "defaultCommandShell") &&
      !isCommandShellId(value.defaultCommandShell)
    ) {
      throw Object.assign(new Error("defaultCommandShell is invalid"), {
        errorCode: ErrorCodes.COMMAND_SHELL_INVALID,
      });
    }
    if (Object.prototype.hasOwnProperty.call(value, "backgroundJobContinuationEnabled") && typeof value.backgroundJobContinuationEnabled !== "boolean") {
      throw Object.assign(new Error("backgroundJobContinuationEnabled is invalid"), { errorCode: "INVALID_ARGUMENT" });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "maxGlobalInstructionBytes") &&
      normalizeMaxGlobalInstructionBytes(value.maxGlobalInstructionBytes) !==
        value.maxGlobalInstructionBytes
    ) {
      throw Object.assign(new Error("maxGlobalInstructionBytes is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "codeFontFamily") &&
      value.codeFontFamily !== undefined &&
      typeof value.codeFontFamily !== "string"
    ) {
      throw Object.assign(new Error("codeFontFamily is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "infiniteProviderRetry") &&
      typeof value.infiniteProviderRetry !== "boolean"
    ) {
      throw Object.assign(new Error("infiniteProviderRetry is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "keepAwakeWhileRunning") &&
      typeof value.keepAwakeWhileRunning !== "boolean"
    ) {
      throw Object.assign(new Error("keepAwakeWhileRunning is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "scheduledTasksEnabled") &&
      typeof value.scheduledTasksEnabled !== "boolean"
    ) {
      throw Object.assign(new Error("scheduledTasksEnabled is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "jevEnabled") &&
      typeof value.jevEnabled !== "boolean"
    ) {
      throw Object.assign(new Error("jevEnabled is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "codemodeEnabled") &&
      typeof value.codemodeEnabled !== "boolean"
    ) {
      throw Object.assign(new Error("codemodeEnabled is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "transcriptDisplayMode") &&
      value.transcriptDisplayMode !== "flat" &&
      value.transcriptDisplayMode !== "command-first" &&
      value.transcriptDisplayMode !== "fully-folded"
    ) {
      throw Object.assign(new Error("transcriptDisplayMode is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "autoCollapseSettledGroups") &&
      typeof value.autoCollapseSettledGroups !== "boolean"
    ) {
      throw Object.assign(new Error("autoCollapseSettledGroups is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "autoCollapseThinking") &&
      typeof value.autoCollapseThinking !== "boolean"
    ) {
      throw Object.assign(new Error("autoCollapseThinking is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (Object.prototype.hasOwnProperty.call(value, "sessionContextDefaultOpen") && typeof value.sessionContextDefaultOpen !== "boolean") {
      throw Object.assign(new Error("sessionContextDefaultOpen is invalid"), { errorCode: ErrorCodes.INVALID_PARAMS });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "macosWindowTranslucency") &&
      typeof value.macosWindowTranslucency !== "boolean"
    ) {
      throw Object.assign(new Error("macosWindowTranslucency is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (Object.prototype.hasOwnProperty.call(value, "startupAnimation")) {
      const startupAnimation = value.startupAnimation;
      if (
        !startupAnimation ||
        typeof startupAnimation !== "object" ||
        Array.isArray(startupAnimation) ||
        Object.entries(startupAnimation).some(
          ([key, field]) =>
            (key !== "enabled" && key !== "skipWhenReady") ||
            typeof field !== "boolean",
        )
      ) {
        throw Object.assign(new Error("startupAnimation is invalid"), {
          errorCode: ErrorCodes.INVALID_PARAMS,
        });
      }
    }
    const radialMenuProblem = radialMenuWriteError(value.radialMenu);
    if (radialMenuProblem) {
      throw Object.assign(new Error(radialMenuProblem), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    const sidebarModulesProblem = sidebarModulesWriteError(
      (value as T & { sidebarModules?: unknown }).sidebarModules,
    );
    if (sidebarModulesProblem) {
      throw Object.assign(new Error(sidebarModulesProblem), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "updatePreference") &&
      value.updatePreference !== "automatic" &&
      value.updatePreference !== "manual"
    ) {
      throw Object.assign(new Error("updatePreference is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "updateChannel") &&
      value.updateChannel !== "stable" &&
      value.updateChannel !== "beta"
    ) {
      throw Object.assign(new Error("updateChannel is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (
      Object.prototype.hasOwnProperty.call(value, "lastNotifiedUpdateVersion") &&
      (typeof value.lastNotifiedUpdateVersion !== "string" ||
        value.lastNotifiedUpdateVersion.trim().length === 0 ||
        value.lastNotifiedUpdateVersion.length > 128)
    ) {
      throw Object.assign(new Error("lastNotifiedUpdateVersion is invalid"), {
        errorCode: ErrorCodes.INVALID_PARAMS,
      });
    }
    if (Object.prototype.hasOwnProperty.call(value, "networkProxy")) {
      const proxy = validateNetworkProxy(value.networkProxy);
      if (!proxy.ok) {
        throw Object.assign(new Error(proxy.error), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      value.networkProxy = proxy.value;
    }
    if (Object.prototype.hasOwnProperty.call(value, "speech")) {
      (value as T & { speech?: unknown }).speech = validateSpeechSettings(
        (value as { speech?: unknown }).speech,
      );
    }
    return settings;
  };

  const listRuntimeProviders = async (includeDisabled = true) => {
    const host = getHost();
    if (!host) throw new Error("host unavailable");
    const result = await host.call<{ providers: RuntimeProvider[] }>(
      "providers.list",
      { includeDisabled },
    );
    await modelsDevCatalog.ensureLoaded();
    for (const provider of result.providers) modelsDevCatalog.configureAccount(provider);
    return result.providers;
  };

  const enrichProviderList = async <T extends RuntimeProvider>(result: {
    providers: T[];
  }) => {
    await modelsDevCatalog.ensureLoaded();
    return {
      ...result,
      providers: result.providers.map((provider) => enrichProvider(provider)),
    };
  };

  const loadSessionCapabilityDefaults =
    async (): Promise<SessionCapabilityDefaults> => {
      const host = getHost();
      if (!host) return {};
      try {
        const settings = await host.call<SessionCapabilityDefaults>("settings.get");
        return {
          defaultProviderId: settings?.defaultProviderId,
          defaultModelId: settings?.defaultModelId,
        };
      } catch {
        return {};
      }
    };

  const sessionCapabilityContext = async () => {
    const [providers, defaults] = await Promise.all([
      listRuntimeProviders(),
      loadSessionCapabilityDefaults(),
    ]);
    return { providers, defaults };
  };

  const resolveSessionCapabilityTarget = (
    session: RuntimeSession,
    providers: readonly RuntimeProvider[],
    defaults?: SessionCapabilityDefaults,
  ): { provider: RuntimeProvider; modelId: string } | null => {
    const pinnedProvider = session.providerId
      ? providers.find((item) => item.id === session.providerId)
      : undefined;
    if (session.providerId && (!pinnedProvider || pinnedProvider.enabled === false)) return null;
    const provider =
      pinnedProvider ||
      (defaults?.defaultProviderId
        ? providers.find((item) => item.id === defaults.defaultProviderId)
        : undefined);
    if (!provider) return null;
    const pinnedModelId =
      pinnedProvider && session.modelId ? session.modelId : undefined;
    const inheritedModelId =
      provider.id === defaults?.defaultProviderId
        ? defaults.defaultModelId
        : undefined;
    const modelId =
      pinnedModelId ||
      inheritedModelId ||
      provider.models?.[0]?.id ||
      provider.defaultModelId;
    if (!modelId) return null;
    return { provider, modelId };
  };

  const enrichSession = <T extends RuntimeSession>(
    session: T,
    providers: readonly RuntimeProvider[],
    defaults?: SessionCapabilityDefaults,
  ): T & ThinkingCapabilities & { supportsVision: boolean } => {
    const target = resolveSessionCapabilityTarget(session, providers, defaults);
    if (!target) {
      return {
        ...session,
        supportsReasoning: false,
        supportsVision: false,
        supportedThinkingLevels: ["off"],
      };
    }
    const { provider, modelId } = target;
    modelsDevCatalog.configureAccount(provider);
    const catalogConfig = catalogModelConfigFor(modelsDevCatalog, {
      providerId: provider.id, vendorKey: provider.vendorKey, baseUrl: provider.baseUrl, modelId,
    });
    const modelConfig = modelConfigWithBinding(
      catalogConfig,
      bindingForModel(provider, modelId),
    );
    return {
      ...session,
      ...capabilitiesFromModelConfig(modelConfig),
      supportsVision: visionFromModelConfig(modelConfig),
    };
  };

  return {
    bindingForModel,
    modelsDevModelFor,
    effectiveSubagentModelConfig,
    enrichProvider,
    normalizeThinkingLevel,
    normalizeSettings,
    validateSettingsWrite,
    listRuntimeProviders,
    enrichProviderList,
    sessionCapabilityContext,
    enrichSession,
  };
}
