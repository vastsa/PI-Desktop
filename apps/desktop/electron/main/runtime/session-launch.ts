import { runtimeToolDefinitions } from "./tool-binding";
import { instructionRuntimeId } from "./context-providers";
import { createSessionModelResolver } from "./session-model-resolution";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { currentModeBundle, sessionSubagents } from "./mode-subagents";
import { enabledModeSkillsOrNone } from "./mode-skills";
import type { ModeCatalogService } from "./mode-catalog";
import { legacyPtcResources } from "./legacy-ptc";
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
  acceptsCodemodePreference,
  imageGenerationBindings,
  isAgentLikeMode,
  isCommandShellCatalog,
  isImageOnlyChatModel,
  isLocalEngineBaseUrl,
  JEV_API_KEY_SECRET_REF,
  type McpServerRecord,
  type Mode,
  type ModeDefinition,
  type LiveContextWindowMetadata,
  type ModelBinding,
  type ModelInfo,
  modelWireIdsEqual,
  normalizeFastModeTier,
  normalizeMode,
  type SessionThinkingLevel,
  ErrorCodes as SharedErrorCodes,
  trustedExtensionAgentKeyFromProviderId,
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
import { createUserSkillResolver } from "./user-skill-resolver";
import { createSessionSkillScopes } from "./session-skill-scopes";
import type { UserMcpRuntime, UserMcpWorkspaceOptions } from "../user-mcp";
import type { RuntimeState } from "./context";
import { probeModelList } from "../model-discovery";
import type { RuntimeProvider } from "./provider-catalog";
import { prepareExpertForTurnLaunch, type ExpertServices, type ExpertSidecarPayload } from "../experts/index";
import { normalizeBaseMode, normalizeProviderRetryRules, type SessionExpertBinding } from "@pi-desktop/shared";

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
  getModeCatalog?: () => ModeCatalogService;
  getExpertServices?: () => ExpertServices | undefined;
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
  onLiveContextWindow?: (
    providerId: string,
    modelId: string,
    contextWindow: number,
    metadata?: LiveContextWindowMetadata,
  ) => void;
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
  getModeCatalog,
  getExpertServices,
  pluginActiveInProject,
  bindingForModel,
  effectiveSubagentModelConfig,
  normalizeThinkingLevel,
  onLiveContextWindow,
}: SessionLaunchRuntimeDependencies) {
  const isHostUnavailable = (error: unknown): boolean =>
    (error as { errorCode?: string } | null | undefined)?.errorCode ===
    ErrorCodes.HOST_UNAVAILABLE;
  async function refreshUserMcp(
    projectPath: string | null | undefined = getWorkspacePath(),
    options: UserMcpWorkspaceOptions = {},
  ): Promise<McpServerRecord[]> {
    if (!runtimeState.host?.isAvailable()) return [];
    const identity = projectPath ?? null;
    const remote = options.remote ?? userMcp.isRemoteWorkspace(identity);
    try {
      let servers: McpServerRecord[];
      if (remote && identity && !identity.startsWith("remote-project:")) {
        // #3351: a legacy remote session stores the remote directory as its
        // project identity. That names a scope, never a local folder: take the
        // global servers enabled for it without scanning a local directory that
        // happens to carry the same path.
        const result = await runtimeState.host!.call<{ servers: McpServerRecord[] }>("mcp.list", {
          level: "global",
          projectPath: identity,
        });
        servers = (result.servers ?? []).filter((server) => server.enabled);
      } else {
        const result = await runtimeState.host!.call<{ servers: McpServerRecord[] }>("mcp.active", {
          projectPath: identity,
        });
        servers = result.servers ?? [];
      }
      userMcp.setRecords(servers, identity, { remote });
      return servers;
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "mcp active list failed", { data: String(error) });
      }
      return [];
    }
  }

  // This runtime prepares and publishes each turn's Skill sources, so it owns
  // their registry; Main hands it to the sidecar and IPC revocation paths.
  const skillScopes = createSessionSkillScopes();
  const { activeUserSkills, prepareLaunch, loadUserSkillBody } = createUserSkillResolver(runtimeState, sessionProjects, logger, skillScopes);

  /** User subagent definitions filtered by project scope (D202). */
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
          id: record.id, document: await readFile(record.path, "utf8"), filePath: record.path,
          ...(record.privateSkills?.length ? { privateSkills: record.privateSkills } : {}),
        });
      } catch (error) {
        logger.app("plugin", "warn", "subagent document unreadable", { data: { id: record.id, error: String(error) } });
      }
    }
    return documents;
  }

  /** Disabled builtin subagent ids (D202). */
  async function disabledBuiltinSubagents(): Promise<string[]> {
    if (!runtimeState.host?.isAvailable()) return [];
    try {
      const result = await runtimeState.host!.call<{ disabled: string[] }>("agents.disabledBuiltins");
      return result.disabled ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "builtin subagent state failed", { data: String(error) });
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
      const result = await runtimeState.host!.call<{ disabled: string[] }>("skills.disabledBuiltins");
      return result.disabled ?? [];
    } catch (error) {
      if (!isHostUnavailable(error)) {
        logger.app("plugin", "warn", "builtin skill state failed", { data: String(error) });
      }
      throw error;
    }
  }

  /** Built-in disabled skills including inline-visualization toggle. */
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

  async function discoveredContextWindow(
    provider: RuntimeProvider,
    modelId: string,
    /**
     * The stored provider credential, already resolved by the caller. Host
     * `providers.list` exposes `hasSecret`, not the key itself, so an
     * authenticated local engine would otherwise answer 401 with
     * `Bearer unused` and the launch would keep the stale published window.
     */
    credential?: { apiKey?: string },
  ): Promise<number | undefined> {
    const baseUrl = (provider.baseUrl ?? "").trim().replace(/\/+$/, "");
    if (isLocalEngineBaseUrl(baseUrl)) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1_500);
        try {
          const probeStartedAt = Date.now();
          const probe = await probeModelList({
            baseUrl,
            apiKey: credential?.apiKey ?? provider.apiKey ?? "unused",
            headers: provider.headers,
            discoveryStyle: "openai_models",
            signal: controller.signal,
          });
          const live = probe.models.find((model) => modelWireIdsEqual(model.modelId, modelId))?.contextWindow;
          if (typeof live === "number" && Number.isSafeInteger(live) && live > 0) {
            onLiveContextWindow?.(provider.id, modelId, live, {
              baseUrl,
              probeStartedAt,
            });
            return live;
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // Fall back to the cached discovery below.
      }
    }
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

  const resolveSessionModel = createSessionModelResolver({ runtimeState, modelsDevCatalog, vendorOAuth,
    bindingForModel, normalizeThinkingLevel, discoveredContextWindow });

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
      /**
       * `false` for a one-shot request that borrows the session's identity
       * but never runs a turn in it (the voice classifier): it must not
       * re-register the project a running turn of that session resolves
       * Skills, plugins and tools against.
       */
      registerSession?: boolean;
    } = {},
  ) {
    if (!runtimeState.host) throw new Error("host unavailable");
    const registerSession = overrides.registerSession !== false;
    const remoteWorkspace = session.remoteWorkspace as { hostKey: string; path: string } | undefined;
    const skillSources = prepareLaunch(sessionId, remoteWorkspace);
    await modelsDevCatalog.ensureLoaded();
    const remoteBoot = remoteWorkspace ? getActiveRemoteHostsBoot() : null;
    if (remoteWorkspace && !remoteBoot) throw new Error("remote host unavailable");
    const commandShell = remoteWorkspace
      ? await remoteBoot!.workspaceCommandShell(remoteWorkspace.hostKey)
      : (await resolveEffectiveCommandShell()).effective!;
    const { provider, providers, secret, modelId, baseUrl, apiStyle, storedModel, modelConfig, thinkingCapabilities, thinkingLevel } =
      await resolveSessionModel(sessionId, session, settings, overrides);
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
    if (!remoteWorkspace && registerSession) sessionProjects.set(sessionId, projectPath ?? null);
    // Everything below is filtered by activation scope: a plugin, MCP server or
    // skill limited to certain projects must be invisible to a session on any
    // other one — not merely refused when called, since a tool the model can see
    // is a tool it will try.
    const userSkills = await activeUserSkills(projectPath, remoteWorkspace);
    // #3351: a remote session keeps its project identity for MCP scope and
    // bindings, while its local stdio servers run on this machine from home:
    // neither a `remote-project:` id nor a legacy remote directory is a local
    // directory to spawn in.
    const userMcpProject = projectPath ?? null;
    const remoteUserMcp = Boolean(remoteWorkspace || userMcpProject?.startsWith("remote-project:"));
    await refreshUserMcp(userMcpProject, { remote: remoteUserMcp });
    const userMcpTools = await userMcp.toolsForProject(userMcpProject);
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
    const catalog = getModeCatalog?.();
    const legacy = await legacyPtcResources(runtimeState.host, catalog, mode, sessionId);
    const modeSkillEntries = await enabledModeSkillsOrNone(legacy ? legacy.skills : catalog, mode);
    const pluginSkills = [
      ...builtinSkills({
        workspacePath: localInstructionRoot,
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
    const bundle = legacy ? legacy.bundle : catalog && await currentModeBundle(catalog, mode);
    const catalogFor = (policy: ModeDefinition["bundle"], root: string | undefined, id: string) =>
      sessionSubagents(policy, async () => loadSubagentDefinitions(root, {
        userDocuments: await activeUserSubagentDocuments(root),
        disabledBuiltins: await disabledBuiltinSubagents(),
      }), id);
    const subagentCatalog = await catalogFor(bundle, projectPath, mode);
    if (catalog) {
      runtimeState.sidecar?.setRoleValidator(async (sessionId, expectedMode, role) => {
        const detail = await runtimeState.host?.call<{ session?: { mode?: string; projectPath?: string } }>(
          "session.get", { id: sessionId, messageLimit: 1 },
        );
        if (!detail?.session || normalizeMode(detail.session.mode) !== expectedMode) return false;
        const saved = await legacyPtcResources(runtimeState.host, catalog, expectedMode, sessionId);
        const policy = saved ? saved.bundle : await currentModeBundle(catalog, expectedMode);
        const current = await catalogFor(policy, detail.session.projectPath, expectedMode);
        return current.definitions.some(candidate => isDeepStrictEqual(candidate, role));
      });
    }
    const subagentBindings = await resolveSubagentProviders({
      definitions: subagentCatalog.definitions,
      providers: providers.providers,
      getSecret: async (id: string) =>
        (await runtimeState.host!.call<{ value?: string }>("providers.getSecret", { id })).value,
      resolveVendorBinding: async (pinned, pinnedModelId) => {
        const vendor = await vendorOAuth.bindingFor(pinned.id, pinnedModelId);
        const row = providers.providers.find(candidate => candidate.id === pinned.id);
        if (!vendor || !row || !bindingForModel(row, pinnedModelId)?.contextWindowPercent) return vendor;
        return { ...vendor, modelConfig: effectiveSubagentModelConfig(row, pinnedModelId, vendor.modelConfig).modelConfig };
      },
      resolveModel: async (pinned, pinnedModelId) => {
        if (pinned.id === provider.id && modelWireIdsEqual(pinnedModelId, modelId)) {
          return { modelConfig, capabilities: thinkingCapabilities };
        }
        const catalogModelConfig = catalogModelConfigFor(modelsDevCatalog, {
          providerId: pinned.id,
          vendorKey: pinned.vendorKey,
          baseUrl: pinned.baseUrl,
          apiStyle: pinned.apiStyle,
          modelId: pinnedModelId,
        });
        const configuredProvider = providers.providers.find(candidate => candidate.id === pinned.id);
        return configuredProvider
          ? effectiveSubagentModelConfig(configuredProvider, pinnedModelId, catalogModelConfig)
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
        const { modelConfig: mc, capabilities: caps } = row.id === provider.id && modelWireIdsEqual(binding.id, modelId)
          ? { modelConfig, capabilities: thinkingCapabilities }
          : effectiveSubagentModelConfig(row, binding.id, catalogModelConfig);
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
          supportsReasoning: caps.supportsReasoning, supportedThinkingLevels: [...caps.supportedThinkingLevels],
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
    const codemodeEnabled = !legacy && (mode === "ptc" || (acceptsCodemodePreference(mode) && settings.codemodeEnabled === true));
    const baseMode = normalizeBaseMode(session.baseMode ?? mode);
    let expertPayload: ExpertSidecarPayload | undefined;
    const expertBinding = session.expert as SessionExpertBinding | null | undefined;
    const expertSvc = getExpertServices?.();
    if (expertBinding && expertSvc) {
      expertPayload = await prepareExpertForTurnLaunch({
        sessionId,
        binding: expertBinding,
        baseMode,
        projectPath: projectPath ?? null,
        workspacePath: workspaceRoot ?? projectPath,
        remoteWorkspace: Boolean(remoteWorkspace),
        host: runtimeState.host!,
        registry: expertSvc.registry,
        instances: expertSvc.instances,
        mcp: expertSvc.mcp,
        onExpertsChanged: expertSvc.onExpertsChanged,
      });
    }
    let jevApiKey: string | undefined;
    if (!legacy && isAgentLikeMode(mode) && settings.jevEnabled === true) {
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
    const localExpertRoleNames = new Set(
      (expertPayload?.localSubagents ?? []).map((sub) => sub.name.trim().toLowerCase()),
    );
    const subagents = expertPayload
      ? [
          ...expertPayload.localSubagents,
          ...(expertPayload.inheritGlobalSubagents
            ? subagentCatalog.definitions.filter(
                (def) => !localExpertRoleNames.has(def.name.trim().toLowerCase()),
              )
            : []),
        ]
      : subagentCatalog.definitions;
    const planTaskActive = session.task?.kind === "plan" && session.task?.phase !== "executing";
    // Published by the caller once the Host admits this launch's turn.
    const publishSkillSources = registerSession ? skillSources(projectPath, userSkills) : undefined;
    return {
      publishSkillSources,
      providerId: provider.id,
      modelId,
      projectPath,
      workspaceRoot,
      sidecarParams: {
        sessionId,
        pluginModelContextEnabled: true,
        mode,
        baseMode,
        ...(planTaskActive ? { planTaskActive: true } : {}),
        ...(overrides.turnId ? { turnId: overrides.turnId } : {}),
        thinkingLevel,
        providerRetryRules: normalizeProviderRetryRules(settings.providerRetryRules),
        infiniteProviderRetry: settings.infiniteProviderRetry === true,
        backgroundJobContinuationEnabled: settings.backgroundJobContinuationEnabled !== false && mode === "agent",
        // Honor `/fast` only for models allowed in settings (ADR 0334).
        fastMode: session.fastMode === true && storedModel?.fastModeAllowed === true,
        // `/ultrafast` shares that switch and opt-in; only the tier differs (#2507).
        fastModeTier: normalizeFastModeTier(session.fastModeTier),
        ...(jevApiKey ? { jevApiKey } : {}),
        // A disabled feature is absent from the prompt rather than advertised
        // and refused on every call (ADR 0342 §13).
        ...(!legacy && isAgentLikeMode(mode) && settings.computerUse?.enabled === true
          ? { computerUseEnabled: true }
          : {}),
        ...(codemodeEnabled ? { codemodeEnabled } : {}),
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
        provider: {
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
        },
        pluginTools: [
          ...runtimeToolDefinitions(
            plugins.getTools().filter(tool => pluginActiveInProject(tool.pluginId, projectPath)),
            userMcpTools, projectPath, codemodeEnabled || mode === "ptc",
          ),
          ...(expertPayload?.mainPrivateTools ?? []).map((tool) => ({
            ...tool,
            name: tool.fullName,
            parameters: tool.schema,
          })),
          ...(expertPayload?.mainPrivateMcpTools ?? []).map((tool) => ({
            ...tool,
            name: tool.fullName,
            mcpServerId: tool.serverId,
            parameters: tool.schema,
          })),
        ],
        pluginSkills: [...pluginSkills, ...(expertPayload?.mainSkills ?? [])],
        ...(expertPayload ? { expert: expertPayload } : {}),
        contextStrategy: settings.contextStrategy,
        trustedExtensions: plugins
          .getAgentExtensions()
          .filter((extension) => pluginActiveInProject(extension.pluginId, projectPath))
          .flatMap((extension) => {
            const loaded = plugins.getLoaded(extension.pluginId);
            if (!loaded || loaded.disposing || !loaded.permissions.has("agent.extension")) return [];
            return [{
              id: extension.id, entry: extension.entry, pluginId: extension.pluginId,
              pluginRuntimeId: instructionRuntimeId(loaded),
              contextStrategies: loaded.manifest.contributes?.contextStrategies,
              label: extension.pluginName, source: "plugin" as const, root: extension.root,
            }];
          }),
        subagents,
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
    skillScopes,
    resolveSessionModel,
  };
}
