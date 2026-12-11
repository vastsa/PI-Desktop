import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sessionSubagents } from "./mode-subagents";
import {
  capabilitiesFromModelConfig,
  clampThinkingLevel,
  loadCustomSystemPrompt,
  loadInstructionChain,
  loadSubagentDefinitions,
  modelConfigWithBinding,
  optionalProviderHeaders,
  resolveSubagentProviders,
  type UserSubagentDocument,
  visionFromModelConfig,
} from "@pi-desktop/agent-runtime";
import {
  type CommandShellCatalog,
  GEN_UI_DIRECTORY_NAME,
  imageGenerationBindings,
  isActiveInProject,
  isCommandShellCatalog,
  isImageOnlyChatModel,
  JEV_API_KEY_SECRET_REF,
  type McpServerRecord,
  type Mode,
  type ModeDefinition,
  type ModelBinding,
  type ModelInfo,
  modelWireIdsEqual,
  normalizeMode,
  type Risk,
  type SessionThinkingLevel,
  ErrorCodes as SharedErrorCodes,
  trustedExtensionAgentKeyFromProviderId,
  type UserSkillRecord,
  type UserSubagentRecord,
} from "@pi-desktop/shared";
import { getActiveRemoteHostsBoot } from "../bootstrap/remote-hosts";
import { builtinSkills, effectiveDisabledBuiltinSkills, VISUALIZE_SKILL_ID } from "../builtin-skills";
import type { Logger } from "../logger";
import {
  catalogModelConfigFor,
  type ModelsDevCatalog,
} from "../models-dev-catalog";
import { OAUTH_AUTH_KIND, type VendorOAuth } from "../oauth";
import type { PluginRuntime } from "../plugin-runtime";
import { loadRemoteWorkspaceInstructions } from "../remote/remote-workspace-instructions.js";
import type { LoadedSkillDocument } from "../skill-document";
import type { UserMcpRuntime } from "../user-mcp";
import type { RuntimeState } from "./context";
import type { RuntimeProvider } from "./provider-catalog";

const ErrorCodes = {
  ...SharedErrorCodes,
  COMMAND_SHELL_INVALID: "COMMAND_SHELL_INVALID",
  SHELL_NOT_FOUND: "SHELL_NOT_FOUND",
  PLAN_EXECUTION_INTERRUPTED: "PLAN_EXECUTION_INTERRUPTED",
  PLAN_PERMISSION_MODE_REQUIRED: "PLAN_PERMISSION_MODE_REQUIRED",
} as const;

export type SessionLaunchRuntimeDependencies = {
  runtimeState: RuntimeState;
  logger: Logger;
  userMcp: UserMcpRuntime;
  plugins: PluginRuntime;
  sessionProjects: Map<string, string | null>;
  dataDir: string;
  vendorOAuth: VendorOAuth;
  modelsDevCatalog: ModelsDevCatalog;
  getWorkspacePath: () => string | null;
  getModeBundle?: (mode: string) => Promise<ModeDefinition["bundle"]>;
  /** The mode's private skills, advertised to the model under scoped ids. */
  getModeSkills?: (mode: string) => Promise<Array<{
    id: string;
    name: string;
    description?: string;
  }>>;
  pluginActiveInProject: (
    pluginId: string,
    projectPath: string | null | undefined,
  ) => boolean;
  bindingForModel: (
    provider: Pick<RuntimeProvider, "models">,
    modelId: string,
  ) => ModelBinding | undefined;
  effectiveSubagentModelConfig: (
    provider: RuntimeProvider,
    modelId: string,
    catalogModelConfig: Parameters<typeof modelConfigWithBinding>[0],
  ) => {
    modelConfig: ReturnType<typeof modelConfigWithBinding>;
    capabilities: ReturnType<typeof capabilitiesFromModelConfig>;
  };
  normalizeThinkingLevel: (value: unknown) => SessionThinkingLevel;
};

export function createSessionLaunchRuntime({
  runtimeState,
  logger,
  userMcp,
  plugins,
  sessionProjects,
  dataDir,
  vendorOAuth,
  modelsDevCatalog,
  getWorkspacePath,
  getModeBundle,
  getModeSkills,
  pluginActiveInProject,
  bindingForModel,
  effectiveSubagentModelConfig,
  normalizeThinkingLevel,
}: SessionLaunchRuntimeDependencies) {
  const isHostUnavailable = (error: unknown): boolean =>
    (error as { errorCode?: string } | null | undefined)?.errorCode ===
    ErrorCodes.HOST_UNAVAILABLE;
  async function refreshUserMcp(
    projectPath: string | null | undefined = getWorkspacePath(),
  ): Promise<McpServerRecord[]> {
    // A dead transport is expected during shutdown and between supervised
    // restarts, and it rejects every call — warning about it would file the
    // routine case under the same log line as a registry that cannot be read.
    // The guard skips the calls that have not started; the catch covers the ones
    // already in flight when the transport closed.
    if (!runtimeState.host?.isAvailable()) return [];
    try {
      const result = await runtimeState.host!.call<{ servers: McpServerRecord[] }>("mcp.active", {
        projectPath: projectPath ?? null,
      });
      const servers = result.servers ?? [];
      // Each workspace keeps its own active list; refreshing this one must not
      // take another project's servers away from a turn running there.
      userMcp.setRecords(servers, projectPath ?? null);
      return servers;
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "mcp active list failed", { data: String(error) });
      }
      return [];
    }
  }

  /** The user's own skills, filtered to the ones a session on this project sees. */
  async function activeUserSkills(
    projectPath: string | undefined,
  ): Promise<UserSkillRecord[]> {
    if (!runtimeState.host?.isAvailable()) return [];
    try {
      const result = await runtimeState.host!.call<{ skills: UserSkillRecord[] }>("skills.active", {
        projectPath: projectPath ?? null,
      });
      return result.skills ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "skills list failed", { data: String(error) });
      }
      return [];
    }
  }

  /**
   * The user's own subagent definitions, filtered to the ones a session on this
   * project sees, as documents the runtime can parse (D202).
   *
   * host-core owns the registry and the activation scope; the document text is
   * read here because this is where the other two definition sources are read
   * too, so all three reach `loadSubagentDefinitions` in the same shape.
   */
  async function activeUserSubagentDocuments(
    projectPath: string | undefined,
  ): Promise<UserSubagentDocument[]> {
    if (!runtimeState.host?.isAvailable()) return [];
    let records: UserSubagentRecord[] = [];
    try {
      const result = await runtimeState.host!.call<{ subagents: UserSubagentRecord[] }>(
        "agents.active",
        { projectPath: projectPath ?? null },
      );
      records = result.subagents ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "subagent list failed", { data: String(error) });
      }
      return [];
    }
    const documents: UserSubagentDocument[] = [];
    const { readFile } = await import("node:fs/promises");
    for (const record of records) {
      try {
        documents.push({
          id: record.id,
          document: await readFile(record.path, "utf8"),
          filePath: record.path,
        });
      } catch (error) {
        // A document deleted behind the registry's back is one lost delegate,
        // never a lost turn.
        logger.app("plugin", "warn", "subagent document unreadable", {
          data: { id: record.id, error: String(error) },
        });
      }
    }
    return documents;
  }

  /**
   * Handles whose shipped definition the user turned off (D202 activation for
   * builtins, which are constants and so have no document to scan).
   *
   * host-core owns the state. An unavailable host, or a failed read, contributes
   * no exclusions: losing a delegate the user kept is worse than offering one
   * they switched off.
   */
  async function disabledBuiltinSubagents(): Promise<string[]> {
    if (!runtimeState.host?.isAvailable()) return [];
    try {
      const result = await runtimeState.host!.call<{ disabled: string[] }>(
        "agents.disabledBuiltins",
      );
      return result.disabled ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "builtin subagent state failed", {
          data: String(error),
        });
      }
      return [];
    }
  }

  /** Built-in skill activation is host-owned and defaults on. */
  async function disabledBuiltinSkills(): Promise<string[]> {
    if (!runtimeState.host?.isAvailable()) {
      throw new Error("host unavailable while reading built-in skill activation");
    }
    try {
      const result = await runtimeState.host!.call<{ disabled: string[] }>(
        "skills.disabledBuiltins",
      );
      return result.disabled ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "builtin skill state failed", {
          data: String(error),
        });
      }
      throw error;
    }
  }

  /**
   * Built-in ids this process treats as off for runtime consumers: the host's
   * activation state plus the inline-visualization switch. The `/` menu and the
   * on-demand `Skill` tool read this, so neither offers the `visualize` skill
   * while the feature is off — and a switch takes effect without a relaunch.
   */
  async function runtimeDisabledBuiltinSkills(): Promise<string[]> {
    const disabled = await disabledBuiltinSkills();
    let visualizations = false;
    if (runtimeState.host?.isAvailable()) {
      try {
        const settings = await runtimeState.host.call<{ inlineVisualizations?: boolean }>(
          "settings.get",
        );
        visualizations = settings.inlineVisualizations === true;
      } catch (error) {
        // An unreadable switch keeps the feature off; it never turns it on.
        if (!isHostUnavailable(error)) {
          logger.app("plugin", "warn", "visualization switch failed", {
            data: String(error),
          });
        }
      }
    }
    return effectiveDisabledBuiltinSkills(disabled, visualizations);
  }

  /**
   * Load one of the user's own skill documents by id, or `null` if there is no
   * such skill — so the caller can fall through to the plugin catalog.
   *
   * The scope check is repeated here rather than trusted from the catalog: a
   * session can outlive the prompt that listed the skill, and re-scoping a skill
   * mid-session should take effect immediately.
   */
  async function loadUserSkillBody(
    id: string,
    projectPath: string | null,
  ): Promise<LoadedSkillDocument | null> {
    if (!runtimeState.host || id.includes("/")) return null;
    const result = await runtimeState.host!.call<{
      skill: UserSkillRecord | null;
      body: string | null;
    }>("skills.read", { id, projectPath });
    const skill = result.skill;
    if (!skill || typeof result.body !== "string") return null;
    if (!isActiveInProject(skill, projectPath)) {
      throw new Error(`skill "${id}" is not enabled for this project`);
    }
    return { id: skill.id, name: skill.name, body: result.body, location: skill.path };
  }

  async function resolveEffectiveCommandShell(): Promise<CommandShellCatalog> {
    if (!runtimeState.host) throw new Error("host unavailable");
    const catalog = await runtimeState.host!.call<CommandShellCatalog>("commandShells.list");
    if (!isCommandShellCatalog(catalog)) {
      throw Object.assign(new Error("Host returned an invalid command shell catalog"), {
        errorCode: ErrorCodes.COMMAND_SHELL_INVALID,
      });
    }
    if (!catalog.effective || !catalog.effective.available) {
      throw Object.assign(
        new Error("No available command shell is configured for this session"),
        { errorCode: ErrorCodes.SHELL_NOT_FOUND },
      );
    }
    return catalog;
  }

  /**
   * The worktree root of an isolated session, resolved by host-core from its
   * own registry; `undefined` for every other session. A missing worktree
   * fails the launch instead of silently falling back to the main checkout.
   */
  async function isolatedWorkspaceRoot(
    sessionId: string,
    session: { worktree?: unknown } | null | undefined,
  ): Promise<string | undefined> {
    if (!session?.worktree) return undefined;
    if (!runtimeState.host) throw new Error("host unavailable");
    const result = await runtimeState.host.call<{ path?: string }>("worktree.location", {
      sessionId,
    });
    const root = typeof result.path === "string" ? result.path.trim() : "";
    if (!root) throw new Error("isolated worktree location unavailable");
    return root;
  }

  async function discoveredContextWindow(provider: RuntimeProvider, modelId: string): Promise<number | undefined> {
    try {
      const { models } = await runtimeState.host!.call<{
        models: (Pick<ModelInfo, "modelId" | "discoveryState"> & { reportedContextWindow?: number })[];
      }>("providers.listModels", {
        providerId: provider.id,
        endpoint: { baseUrl: provider.baseUrl ?? "", apiStyle: provider.apiStyle ?? "" },
      });
      const window = models.find((model) =>
        model.discoveryState === "published" && modelWireIdsEqual(model.modelId, modelId),
      )?.reportedContextWindow;
      return typeof window === "number" && Number.isSafeInteger(window) && window > 0
        ? window
        : undefined;
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("provider", "warn", "model discovery cache read failed", { data: String(error) });
      }
      return undefined;
    }
  }

  // Tool-free completions share the exact model/auth binding with agents,
  // without opening shells, MCP connections, skills or mutating a session.
  async function resolveModelRuntimeBinding(
    session: any, settings: any,
    overrides: { providerId?: string; modelId?: string; thinkingLevel?: SessionThinkingLevel } = {},
  ) {
    if (!runtimeState.host) throw new Error("host unavailable");
    await modelsDevCatalog.ensureLoaded();
    const providers = await runtimeState.host!.call<{ providers: RuntimeProvider[] }>(
      "providers.list",
      { includeDisabled: false },
    );
    for (const row of providers.providers) modelsDevCatalog.configureAccount(row);
    const requestedProviderId = overrides.providerId ?? session.providerId;
    const extensionAgentKey = requestedProviderId
      ? trustedExtensionAgentKeyFromProviderId(requestedProviderId)
      : undefined;
    const provider: RuntimeProvider = extensionAgentKey
      ? {
          id: requestedProviderId!,
          name: "Plugin agent",
          modelId: overrides.modelId ?? session.modelId,
          authKind: "none",
          extensionAgentKey,
        }
      : requestedProviderId
        ? providers.providers.find((item) => item.id === requestedProviderId && item.enabled !== false)!
        :
        providers.providers.find((item) => item.id === settings.defaultProviderId) ||
        providers.providers.find(
          (item) => item.hasSecret || item.hasOauth || item.authKind === "none",
        ) ||
        providers.providers[0];
    if (!provider) {
      throw Object.assign(new Error("No provider configured"), {
        errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
      });
    }
    modelsDevCatalog.configureAccount(provider);
    // Plugin-owned agents resolve credentials and transport inside the trusted
    // extension; the host never reads or injects a secret for them.
    const isExtensionAgent = Boolean(extensionAgentKey);
    const isVendorAccount = !isExtensionAgent && provider.authKind === OAUTH_AUTH_KIND;
    const secret = isExtensionAgent || isVendorAccount
      ? { value: undefined }
      : await runtimeState.host!.call<{ value?: string }>("providers.getSecret", {
          id: provider.id,
        });
    if (!secret.value && !isExtensionAgent && !isVendorAccount && provider.authKind !== "none") {
      throw Object.assign(new Error("Provider API key missing"), {
        errorCode: ErrorCodes.PROVIDER_SECRET_MISSING,
      });
    }
    const modelId = isExtensionAgent
      ? overrides.modelId ?? session.modelId
      : (provider.id === requestedProviderId
        ? overrides.modelId ?? session.modelId
        : undefined) ||
      (provider.id === settings.defaultProviderId
        ? settings.defaultModelId
        : undefined) ||
      provider.models?.[0]?.id ||
      provider.defaultModelId;
    if (!modelId) {
      throw Object.assign(new Error("No model selected for provider"), {
        errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
      });
    }
    // The authenticated collection owns a vendor account's available model IDs
    // and wire endpoint. models.dev owns metadata; one account can span multiple
    // wire APIs and gateway catalogs.
    const vendorBinding = isVendorAccount
      ? await vendorOAuth
          .bindingFor(provider.id, modelId)
          .catch(() => undefined)
      : undefined;
    if (isVendorAccount && !vendorBinding) {
      throw Object.assign(
        new Error(`Vendor account does not offer model "${modelId}"`),
        { errorCode: ErrorCodes.MODEL_NOT_CONFIGURED },
      );
    }
    const storedModel = bindingForModel(provider, modelId);
    const apiStyle = vendorBinding?.apiStyle ?? provider.apiStyle;
    const baseUrl = vendorBinding?.baseUrl ?? provider.baseUrl;
    const catalogModelConfig = vendorBinding?.modelConfig ??
      catalogModelConfigFor(modelsDevCatalog, {
        providerId: provider.id,
        vendorKey: provider.vendorKey,
        baseUrl,
        apiStyle,
        modelId,
      });
    // The stored binding owns the model's effective capabilities: an explicit
    // supportsImages/supportsDocuments pin must reach the send path even when
    // the catalog row (or a catalog miss on a custom provider) disagrees, and
    // the alias/id spelling a custom endpoint serves must not pick a catalog
    // row that would undo it (#2120). The subagent path and enrichProvider
    // already apply the binding; the main session was the one path that
    // dropped it. Without a stored binding the catalog answer stands.
    const boundModelConfig = storedModel
      ? modelConfigWithBinding(catalogModelConfig, storedModel)
      : catalogModelConfig;
    // The saved endpoint can serve a different window from the published model.
    // Follow its discovered value for catalog-owned bindings, like the inspector.
    const discoveredWindow = !isVendorAccount && storedModel?.contextWindowSource === "catalog"
      ? await discoveredContextWindow(provider, modelId)
      : undefined;
    const modelConfig = discoveredWindow === undefined ? boundModelConfig : {
      ...boundModelConfig,
      contextWindow: discoveredWindow,
      catalogContextWindow: discoveredWindow,
      limit: { ...boundModelConfig.limit, context: discoveredWindow },
    };
    // Only a pure image-generation endpoint is rejected: a model the user
    // marked for image generation that also supports conversation keeps its
    // chat eligibility (#2253). The catalog row (or a catalog miss on a custom
    // provider) owns the modalities answer; an unknown custom model stays
    // chat-eligible.
    if (isImageOnlyChatModel(
      imageGenerationBindings(settings.imageGenerationModels, settings.imageGeneration),
      provider.id,
      modelId,
      modelConfig,
    )) {
      throw Object.assign(new Error("The image model cannot be used for conversation; select a chat model"), {
        errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
      });
    }
    const thinkingCapabilities = capabilitiesFromModelConfig(modelConfig);
    const thinkingLevel = clampThinkingLevel(
      thinkingCapabilities,
      normalizeThinkingLevel(
        overrides.thinkingLevel ??
          (provider.id === requestedProviderId ? session.thinkingLevel : undefined) ??
          storedModel?.defaultThinkingLevel,
      ),
    );
    const runtimeProvider = {
      id: provider.id,
      name: provider.name,
      vendorKey: provider.vendorKey,
      baseUrl,
      modelId,
      apiKey: secret.value || "",
      authKind: provider.authKind,
      extensionAgentKey: provider.extensionAgentKey,
      apiStyle,
      ...optionalProviderHeaders(provider.headers),
      supportsReasoning: thinkingCapabilities.supportsReasoning,
      supportsVision: visionFromModelConfig(modelConfig),
      supportedThinkingLevels: [...thinkingCapabilities.supportedThinkingLevels],
      ...(modelConfig ? { modelConfig } : {}),
    };
    return { providers, provider, modelId, storedModel, thinkingLevel, runtimeProvider };
  }

  async function resolveCompletionProvider(
    session: Record<string, unknown>, settings: any,
    overrides: { providerId?: string; modelId?: string; thinkingLevel?: SessionThinkingLevel } = {},
  ) {
    const resolved = await resolveModelRuntimeBinding(session, settings, overrides);
    if (resolved.runtimeProvider.extensionAgentKey) {
      throw Object.assign(new Error("This provider does not support direct completion"), {
        errorCode: ErrorCodes.MODEL_NOT_CONFIGURED,
      });
    }
    return { providerId: resolved.provider.id, provider: resolved.runtimeProvider };
  }

  async function resolveAgentRuntimeLaunch(
    sessionId: string,
    session: any,
    settings: any,
    overrides: {
      mode?: Mode;
      turnId?: string;
      providerId?: string;
      modelId?: string;
      thinkingLevel?: SessionThinkingLevel;
    } = {},
  ) {
    if (!runtimeState.host) throw new Error("host unavailable");
    const remoteWorkspace = session.remoteWorkspace as { hostKey: string; path: string } | undefined;
    const remoteBoot = remoteWorkspace ? getActiveRemoteHostsBoot() : null;
    if (remoteWorkspace && !remoteBoot) throw new Error("remote host unavailable");
    const commandShell = remoteWorkspace
      ? await remoteBoot!.workspaceCommandShell(remoteWorkspace.hostKey)
      : (await resolveEffectiveCommandShell()).effective!;
    const { providers, provider, modelId, storedModel, thinkingLevel, runtimeProvider } =
      await resolveModelRuntimeBinding(session, settings, overrides);
    const projectPath =
      typeof session.projectPath === "string" && session.projectPath.trim()
        ? session.projectPath.trim()
        : undefined;
    const localInstructionRoot = remoteWorkspace ? undefined : projectPath;
    // ADR 0329: an isolated session reads and writes files in its worktree.
    // `projectPath` stays the project identity (memory, skills, plugins, MCP,
    // subagents, group context); only files follow `workspaceRoot`. Remote
    // workspaces are never isolated.
    const workspaceRoot = remoteWorkspace
      ? undefined
      : await isolatedWorkspaceRoot(sessionId, session);
    let projectInstructions = await loadInstructionChain(
      remoteWorkspace ? undefined : (workspaceRoot ?? projectPath),
    );
    if (remoteWorkspace) {
      projectInstructions = await loadRemoteWorkspaceInstructions(
        remoteBoot!.workspaceFiles, remoteWorkspace, projectInstructions,
      );
    }
    // pi-compatible SYSTEM.md / APPEND_SYSTEM.md (issue #542): resolved once
    // per launch; a change retires the runtime through the reuse match.
    const customSystemPrompt = await loadCustomSystemPrompt(localInstructionRoot);
    let projectMemory: string | undefined;
    if (projectPath) {
      try {
        const result = await runtimeState.host!.call<{
          context?: {
            roots?: Array<{ path?: string }>;
            instructions?: string;
            memory?: { content?: string };
          } | null;
        }>("project.group.context", { path: projectPath });
        const groupRoots = result.context?.roots ?? [];
        // An isolated session's root is its worktree; the group's other roots
        // are outside it and are not advertised (ADR 0329).
        const groupRootGuide = !workspaceRoot && groupRoots.length > 1
          ? [
              `Primary root: ${groupRoots[0]?.path ?? projectPath}`,
              ...groupRoots.slice(1).map((root) => `Additional root: ${root.path}`),
              "Use an absolute path when reading or editing an additional root.",
            ].join("\n")
          : "";
        const groupInstructions = result.context?.instructions?.trim();
        if (groupRootGuide || groupInstructions) {
          projectInstructions = {
            entries: [
              ...(projectInstructions?.entries ?? []),
              ...(groupRootGuide
                ? [{ source: "ChatGPT Project folders", content: groupRootGuide }]
                : []),
              ...(groupInstructions
                ? [{ source: "ChatGPT Project instructions", content: groupInstructions }]
                : []),
            ],
          };
        }
        const groupMemory = result.context?.memory?.content?.trim();
        if (groupMemory) projectMemory = groupMemory;
        if (!result.context) {
          const legacy = await runtimeState.host!.call<{
            memory?: { content?: string };
          }>("project.memory.get", { path: projectPath });
          const content = legacy.memory?.content?.trim();
          if (content) projectMemory = content;
        }
      } catch {
        // Project context is best effort; it must never prevent a session launch.
        try {
          const legacy = await runtimeState.host!.call<{
            memory?: { content?: string };
          }>("project.memory.get", { path: projectPath });
          const content = legacy.memory?.content?.trim();
          if (content) projectMemory = content;
        } catch {
          // Legacy memory is also best effort.
        }
      }
    }
    sessionProjects.set(sessionId, projectPath ?? null);
    // Everything below is filtered by activation scope: a plugin, MCP server or
    // skill limited to certain projects must be invisible to a session on any
    // other one — not merely refused when called, since a tool the model can see
    // is a tool it will try.
    const userSkills = await activeUserSkills(projectPath);
    await refreshUserMcp(projectPath);
    const userMcpTools = await userMcp.toolsForProject(projectPath ?? null);
    // Skill catalog (D174): only id/name/description cross to the sidecar; the
    // document body is fetched on demand through the local `Skill` tool. Host
    // skills come first so a plugin's entry reads as a refinement of them, and
    // the user's own skills come last so they win a name clash in the model's
    // reading order.
    // The inline-visualization switch owns the `visualize` skill: with the
    // feature off it is withheld here, which also drops the directory below.
    const disabledSkillIds = effectiveDisabledBuiltinSkills(
      await disabledBuiltinSkills(),
      settings.inlineVisualizations === true,
    );
    // A mode-private skill is scoped by the session's mode: its id carries the
    // mode prefix, so a same-named global or plugin skill stays a different
    // entry and a disabled or moved document is simply absent (issue #2544 §3).
    const mode = normalizeMode(overrides.mode ?? session.mode ?? settings.defaultMode ?? "agent");
    const modeSkillEntries = await getModeSkills?.(mode).catch(() => []) ?? [];
    const pluginSkills = [
      ...builtinSkills({
        workspacePath: projectPath,
        pluginPaths: plugins.listLoaded().map((loaded) => loaded.path),
        disabledIds: disabledSkillIds,
        remote: Boolean(remoteWorkspace),
      }),
      ...plugins
        .getSkills()
        .filter((skill) => pluginActiveInProject(skill.pluginId, projectPath))
        .map((skill) => ({
          id: skill.id,
          name: skill.name,
          description: skill.description,
        })),
      ...userSkills.map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
      })),
      ...modeSkillEntries,
    ];
    // Subagents (ADR 0062): definitions are re-read per launch so editing
    // `~/.agents/subagents` or the registry takes effect on the next prompt, and every
    // pinned model is resolved here because credentials and the models.dev catalog
    // live on this side. The user's own definitions (D202) are scope-filtered like the
    // skills above; a delegate the model can see is one it will try to call.
    const bundle = await getModeBundle?.(mode);
    const catalogFor = (policy: ModeDefinition["bundle"], root: string | undefined, id: string) =>
      sessionSubagents(policy, async () => loadSubagentDefinitions(root, {
        userDocuments: await activeUserSubagentDocuments(root),
        disabledBuiltins: await disabledBuiltinSubagents(),
      }), id);
    const subagentCatalog = await catalogFor(bundle, projectPath, mode);
    if (getModeBundle) {
      runtimeState.sidecar?.setRoleValidator(async (sessionId, expectedMode, role) => {
        const detail = await runtimeState.host?.call<{ session?: { mode?: string; projectPath?: string } }>(
          "session.get", { id: sessionId, messageLimit: 1 },
        );
        if (!detail?.session || normalizeMode(detail.session.mode) !== expectedMode) return false;
        const current = await catalogFor(await getModeBundle(expectedMode), detail.session.projectPath, expectedMode);
        return current.definitions.some(candidate => isDeepStrictEqual(candidate, role));
      });
    }
    const subagentBindings = await resolveSubagentProviders({
      definitions: subagentCatalog.definitions,
      providers: providers.providers,
      getSecret: async (id: string) =>
        (await runtimeState.host!.call<{ value?: string }>("providers.getSecret", { id })).value,
      resolveVendorBinding: (pinned, pinnedModelId) =>
        vendorOAuth.bindingFor(pinned.id, pinnedModelId),
      resolveModel: async (pinned, pinnedModelId) => {
        const catalogModelConfig = catalogModelConfigFor(modelsDevCatalog, {
          providerId: pinned.id,
          vendorKey: pinned.vendorKey,
          baseUrl: pinned.baseUrl,
          apiStyle: pinned.apiStyle,
          modelId: pinnedModelId,
        });
        const configuredProvider = providers.providers.find(
          (candidate) => candidate.id === pinned.id,
        );
        return configuredProvider
          ? effectiveSubagentModelConfig(
              configuredProvider,
              pinnedModelId,
              catalogModelConfig,
            )
          : {
              modelConfig: catalogModelConfig,
              capabilities: capabilitiesFromModelConfig(catalogModelConfig),
            };
      },
    });
    // Delegation model catalog: every model binding flagged
    // `availableForSubagents` is pre-resolved so the system prompt can list
    // them and the parent agent can pass them to `Task.model` without an
    // extra RPC round-trip. Statically pinned entries from definitions take
    // precedence — they were resolved above with stricter diagnostics.
    const subagentModelKeys: string[] = [];
    for (const row of providers.providers) {
      if (!row.enabled) continue;
      for (const binding of row.models ?? []) {
        if (!binding.availableForSubagents) continue;
        let key = `${row.vendorKey ?? row.name}/${binding.id}`;
        // Two provider rows can share a vendor alias. Opting in one row must
        // not authorize the credential-bearing pin resolved from another row.
        if (subagentBindings.providers[key]?.id && subagentBindings.providers[key].id !== row.id) {
          key = `${row.id}/${binding.id}`;
        }
        if (subagentBindings.providers[key]) {
          subagentModelKeys.push(key);
          continue; // already resolved, and independently opted in
        }
        const isVendorAccount = row.authKind === OAUTH_AUTH_KIND;
        let apiKey = "";
        if (!isVendorAccount && row.authKind !== "none") {
          try {
            apiKey =
              (
                await runtimeState.host!.call<{ value?: string }>("providers.getSecret", {
                  id: row.id,
                })
              ).value ?? "";
          } catch {
            continue; // skip if secret unavailable
          }
          if (!apiKey) continue;
        }
        let catalogModelConfig: Parameters<typeof modelConfigWithBinding>[0];
        if (isVendorAccount) {
          const vb = await vendorOAuth.bindingFor(row.id, binding.id);
          if (!vb) continue;
          catalogModelConfig =
            vb.modelConfig ?? catalogModelConfigFor(modelsDevCatalog, {
              providerId: row.id,
            vendorKey: row.vendorKey,
              baseUrl: vb.baseUrl ?? row.baseUrl,
              apiStyle: vb.apiStyle ?? row.apiStyle,
              modelId: binding.id,
            });
        } else {
          catalogModelConfig = catalogModelConfigFor(modelsDevCatalog, {
            providerId: row.id,
            vendorKey: row.vendorKey,
            baseUrl: row.baseUrl,
            apiStyle: row.apiStyle,
            modelId: binding.id,
          });
        }
        const effective = effectiveSubagentModelConfig(
          row,
          binding.id,
          catalogModelConfig,
        );
        const mc = effective.modelConfig;
        const caps = effective.capabilities;
        subagentBindings.providers[key] = {
          id: row.id,
          name: row.name,
          ...(row.vendorKey ? { vendorKey: row.vendorKey } : {}),
          ...(row.baseUrl ? { baseUrl: row.baseUrl } : {}),
          modelId: binding.id,
          apiKey,
          ...(row.authKind ? { authKind: row.authKind } : {}),
          ...(row.apiStyle ? { apiStyle: row.apiStyle } : {}),
          ...optionalProviderHeaders(row.headers),
          supportsReasoning: caps.supportsReasoning,
          supportedThinkingLevels: [...caps.supportedThinkingLevels],
          ...(mc ? { modelConfig: mc } : {}),
        };
        subagentModelKeys.push(key);
      }
    }

    const subagentDiagnostics = [
      ...subagentCatalog.diagnostics,
      ...subagentBindings.diagnostics,
    ];
    if (subagentDiagnostics.length > 0) {
      logger.app("session", "warn", "subagent definitions have problems", {
        sessionId,
        data: { diagnostics: subagentDiagnostics },
      });
    }
    // Bind the vendor-account rows this turn is allowed to sign requests with:
    // the session's own provider plus any row a pinned subagent resolved to. The
    // sidecar may then ask main for request auth, but only for a row named here,
    // and the set is rewritten on every launch.
    runtimeState.sidecar?.setVendorAuthBindings(
      sessionId,
      [
        provider.id,
        ...Object.values(subagentBindings.providers).map((binding) => binding.id),
      ]
        .map((id) => providers.providers.find((row) => row.id === id))
        .flatMap((row) =>
          row?.authKind === OAUTH_AUTH_KIND
            ? [{ providerId: row.id }]
            : [],
        ),
    );
    let jevApiKey: string | undefined;
    if (mode === "agent" && settings.jevEnabled === true) {
      try {
        const saved = await runtimeState.host!.call<{ value?: string | null }>(
          "secrets.getForRuntime",
          { secretRef: JEV_API_KEY_SECRET_REF },
        );
        if (typeof saved.value === "string" && saved.value.trim().length > 0) {
          jevApiKey = saved.value;
        }
      } catch {
        logger.app("session", "warn", "Jev API key could not be loaded", {
          sessionId,
        });
      }
    }
    return {
      providerId: provider.id,
      modelId,
      projectPath,
      workspaceRoot,
      sidecarParams: {
        sessionId,
        pluginModelContextEnabled: true,
        mode,
        ...(overrides.turnId ? { turnId: overrides.turnId } : {}),
        thinkingLevel,
        infiniteProviderRetry: settings.infiniteProviderRetry === true,
        backgroundJobContinuationEnabled: settings.backgroundJobContinuationEnabled === true && mode === "agent",
        // The session `/fast` switch only reaches a model the user allowed it
        // for in model settings (ADR 0334).
        fastMode: (settings.jarvisEnabled === true || session.fastMode === true) && storedModel?.fastModeAllowed === true,
        ...(jevApiKey ? { jevApiKey } : {}),
        // A disabled feature is absent from the prompt rather than advertised
        // and refused on every call (ADR 0342 §13).
        ...(mode === "agent" && settings.computerUse?.enabled === true
          ? { computerUseEnabled: true }
          : {}),
        // Codemode is opt-in and Agent-only (ADR codemode-sandbox-boundary).
        ...(mode === "agent" && settings.codemodeEnabled === true
          ? { codemodeEnabled: true }
          : {}),
        commandShell,
        scratchDir: join(dataDir, "scratch", sessionId),
        // Remote-host tools write on that host; Main can only serve local files.
        // The feature switch and a disabled visualize skill both withhold the
        // directory, so the prompt never points the model at a skill it cannot
        // load or at a card this build will not render.
        ...(remoteWorkspace || disabledSkillIds.includes(VISUALIZE_SKILL_ID)
          ? {}
          : { visualizationsDir: join(dataDir, GEN_UI_DIRECTORY_NAME, sessionId) }),
        attachmentsDir: join(dataDir, "attachments"),
        projectPath,
        ...(remoteWorkspace ? { remoteWorkspace } : {}),
        ...(workspaceRoot ? { workspaceRoot } : {}),
        customSystemPrompt,
        projectInstructions,
        projectMemory,
        provider: runtimeProvider,
        pluginTools: [
          ...plugins
            .getTools()
            .filter((tool) => pluginActiveInProject(tool.pluginId, projectPath))
            .map((tool) => ({
              name: tool.fullName,
              description: tool.description,
              parameters: tool.schema ?? { type: "object", properties: {} },
              ...(tool.risk === "low" || tool.risk === "medium" || tool.risk === "high"
                ? { risk: tool.risk as Risk }
                : {}),
              // Plan-safe action list is forwarded to host-core so it can
              // admit the tool in Plan/Goal modes (ADR 0211).
              ...(tool.planSafeActions && tool.planSafeActions.length > 0
                ? { planSafeActions: tool.planSafeActions }
                : {}),
            })),
          ...userMcpTools.map((tool) => ({
            name: tool.fullName,
            mcpServerId: tool.serverId,
            description: tool.description,
            parameters: tool.schema ?? { type: "object", properties: {} },
          })),
        ],
        // Plugin skills (D174): only the catalog crosses to the sidecar; the
        // document body is fetched on demand through the local `Skill` tool.
        pluginSkills,
        // Trusted extensions enabled for this project (spec 16 §3.2). The set
        // is part of the runtime match, so a toggle retires the runtime.
        trustedExtensions: plugins
          .getAgentExtensions()
          .filter((extension) => pluginActiveInProject(extension.pluginId, projectPath))
          .map((extension) => ({
            id: extension.id,
            entry: extension.entry,
            label: extension.pluginName,
            source: "plugin" as const,
            root: extension.root,
          })),
        subagents: subagentCatalog.definitions,
        subagentProviders: subagentBindings.providers,
        subagentModelKeys,
      },
    };
  }

  return {
    refreshUserMcp,
    activeUserSkills,
    activeUserSubagentDocuments,
    disabledBuiltinSubagents,
    disabledBuiltinSkills,
    runtimeDisabledBuiltinSkills,
    loadUserSkillBody,
    resolveEffectiveCommandShell,
    resolveAgentRuntimeLaunch,
    resolveCompletionProvider,
  };
}
