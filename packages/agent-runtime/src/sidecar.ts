import { parseMcpServerIds, parseMcpToolNames } from "./mcp-tool-selection.js";
/**
 * Node pi agent sidecar.
 * Protocol: NDJSON JSON-RPC on stdio with Electron main.
 * Host access is proxied through main (single host-core process).
 */
import { randomUUID } from "node:crypto";
import { cleanupSessionResources, type ModelAuth } from "@earendil-works/pi-ai";
import { ParentHostProxy } from "./parent-host-proxy.js";
import { visionFromModelConfig } from "./model-capabilities.js";
import { restoreSessionHistory } from "./session-history-restore.js";
import { IDLE_RUNTIME_SWEEP_MS, IdleRuntimes } from "./idle-runtimes.js";
import { classifyAgentError, classifiedRuntimeError } from "./agent-errors.js";
import { ReportAdmission } from "./sidecar-report-admission.js";
import { readLocalRequestErrorDetails } from "./local-request-errors.js";
import type { RuntimeExpertConfig } from "./expert-finish-gate.js";
import {
  DesktopAgentRuntime,
  type DelegationRecord,
  type PluginToolDef,
  type RuntimePrompt,
  type RuntimePromptAttachment,
  type RuntimeProviderConfig,
} from "./runtime.js";
import { getSidecarHealth } from "./sidecar-health.js";
import { SubagentScheduler } from "./subagent-scheduler.js";
import { dispatchSubagentSchedulerRpc } from "./sidecar-subagent-rpc.js";
import type { PluginSkillDef } from "./plugin-skills-prompt.js";
import type { ProviderRetryRule, SessionMessageOrigin, TrustedExtensionSpec } from "@pi-desktop/shared";
import type { ProjectInstructions } from "./project-instructions.js";
import type { CustomSystemPrompt } from "./custom-system-prompt.js";
import { normalizeSupportedThinkingLevels, normalizeThinkingLevel } from "./sidecar-config.js";
import { matchesExpectedTurnId } from "./turn-target.js";
import { applyNodeNetworkProxy } from "./node-proxy.js";
import { applyAdditiveDefaultCaCertificates } from "./system-ca.js";
import { NATIVE_PI_SESSION_PREFIX } from "./native-pi-session-id.js";
import {
  parseModeLaunchParams,
  parseModePromptTurn,
  parseModeTurnNotice,
} from "./modes/mode-params.js";
import {
  acceptsCodemodePreference,
  isCommandShellOption,
  normalizeNetworkProxy,
  OAUTH_AUTH_KIND,
  readNdjsonLines,
} from "@pi-desktop/shared";
import type {
  AgentEventEnvelope,
  AskToolResolution,
  SubagentDefinition,
  ContextCompactionSettings,
  CommandShellOption,
  ModeTurnContext,
  PlanExecution,
  SessionThinkingLevel,
  UiMessage,
} from "@pi-desktop/shared";

type RuntimeMap = Map<string, DesktopAgentRuntime>;

type NativePiServiceFactory = typeof import("./native-pi-session.js")["nativePiService"];
let nativePiServiceFactory: NativePiServiceFactory | undefined;

async function getNativePiService() {
  if (!nativePiServiceFactory) {
    nativePiServiceFactory = (await import("./native-pi-session.js")).nativePiService;
  }
  return nativePiServiceFactory();
}

function nativeProjectPaths(params: { projectPaths?: unknown } | undefined): string[] {
  const value = params?.projectPaths;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

const runtimes: RuntimeMap = new Map();
const subagentScheduler = new SubagentScheduler<DelegationRecord>({
  onLifecycle: event => notify("subagent.lifecycle", event),
  onStatusChanged: (sessionId, subagents) => notify("subagent.statusChanged", { sessionId, subagents }),
  onDeliveriesReady: (sessionId) => {
    notify("subagent.deliveriesReady", { sessionId });
  },
});
let cacheWarmingSessionId: string | undefined;
let cacheWarmingEnabled = false;
let cacheWarmingWaitAllowed = false;
/** Runtimes that hold trusted-extension state and commands, which a rebuild would lose. */
const extensionRuntimes = new WeakSet<DesktopAgentRuntime>();
const idleRuntimes = new IdleRuntimes(runtimes, {
  isPinned: (sessionId, runtime) =>
    sessionId === cacheWarmingSessionId ||
    extensionRuntimes.has(runtime) ||
    subagentScheduler.hasActiveOrPending(sessionId),
  log: (message) => console.error(message),
});
setInterval(() => void idleRuntimes.release(), IDLE_RUNTIME_SWEEP_MS).unref();
const hostProxy = new ParentHostProxy();
const testRuntimeIds = new WeakMap<DesktopAgentRuntime, string>();
function testRuntimeIdentity(sessionId: string) {
  if (process.env.PI_DESKTOP_PLAN_UI_PROBE !== "1") {
    throw Object.assign(new Error("test runtime identity RPC is unavailable"), {
      rpcCode: -32601,
    });
  }
  const runtime = runtimes.get(sessionId);
  if (!runtime) {
    throw Object.assign(new Error("runtime not found for session"), {
      rpcCode: -32000,
      errorCode: "RUNTIME_NOT_FOUND",
    });
  }
  let runtimeId = testRuntimeIds.get(runtime);
  if (!runtimeId) {
    runtimeId = randomUUID();
    testRuntimeIds.set(runtime, runtimeId);
  }
  const status = runtime.getStatus();
  return {
    runtimeId,
    sessionId: runtime.sessionId,
    mode: runtime.getMode(),
    modelId: status.modelId,
    status: {
      isRunning: status.isRunning,
      currentTurnId: status.currentTurnId,
      planningState: status.planningState,
      pendingToolConfirmations: status.pendingToolConfirmations,
      ...(status.pendingPlanId ? { pendingPlanId: status.pendingPlanId } : {}),
    },
  };
}

type RuntimeParams = {
  sessionId: string;
  /** Any valid mode id; validated by `parseModeLaunchParams`. */
  mode?: unknown;
  /** Definition of `mode` resolved by Electron main (ADR mode-definitions). */
  modeDefinition?: unknown;
  /** Durable host turn ID for the prompt currently being executed. */
  turnId?: string;
  pluginModelContextEnabled?: boolean;
  thinkingLevel?: SessionThinkingLevel;
  providerRetryRules?: ProviderRetryRule[];
  infiniteProviderRetry?: boolean;
  backgroundJobContinuationEnabled?: boolean;
  backgroundCompletion?: UiMessage;
  /** Session `/fast` switch AND the model's opt-in, resolved by main (ADR 0334). */
  fastMode?: boolean;
  /** Opt-in TypeSafe classifier credential resolved by Electron main. */
  jevApiKey?: string;
  computerUseEnabled?: boolean;
  codemodeEnabled?: boolean;
  provider: RuntimeProviderConfig;
  commandShell: CommandShellOption;
  pluginTools?: PluginToolDef[];
  pluginSkills?: PluginSkillDef[];
  expert?: RuntimeExpertConfig;
  planTaskActive?: boolean;
  baseMode?: "agent" | "ptc";
  trustedExtensions?: TrustedExtensionSpec[];
  /** Delegates this session may spawn through `Task` (ADR 0062). */
  subagents?: SubagentDefinition[];
  /** Provider bindings for pinned models, keyed by `subagentModelKey`. */
  subagentProviders?: Record<string, RuntimeProviderConfig>;
  /** Opted-in override keys, separate from definition-only pinned bindings. */
  subagentModelKeys?: string[];
  scratchDir?: string;
  /** Per-session visualization directory; omitted for remote sessions. */
  visualizationsDir?: string;
  /** Session-bound workspace root supplied by Electron main. */
  projectPath?: string;
  remoteWorkspace?: { hostKey: string; path: string };
  /** An isolated session's worktree root, supplied by Electron main (ADR 0329). */
  workspaceRoot?: string;
  customSystemPrompt?: CustomSystemPrompt;
  projectInstructions?: ProjectInstructions;
  projectMemory?: string;
  compactionSettings?: ContextCompactionSettings;
  contextStrategy?: string;
  attachmentsDir?: string;
  userMessageId?: string;
  immediateSend?: boolean;
  sessionMessage?: SessionMessageOrigin;
  attachments?: RuntimePromptAttachment[];
};

function write(msg: unknown) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

/**
 * Attach the vendor-account auth resolver to a provider binding.
 *
 * The launch payload for an OAuth row carries no credential at all — main
 * strips it — so the sidecar hands pi-ai a callback that asks main for request
 * auth instead. Main answers only for a provider it bound to this session, and
 * only with a short-lived `ModelAuth`; the refresh token stays on its side.
 */
function withVendorAuth<T extends RuntimeProviderConfig>(
  sessionId: string,
  provider: T,
): T {
  if (provider?.authKind !== OAUTH_AUTH_KIND) return provider;
  return {
    ...provider,
    resolveAuth: () =>
      hostProxy.call<ModelAuth>("provider.resolveAuth", {
        sessionId,
        providerId: provider.id,
      }),
  };
}

function notify(method: string, params: unknown) {
  write({ jsonrpc: "2.0", method, params });
}

function respond(id: string | number, result?: unknown, error?: unknown) {
  if (error) write({ jsonrpc: "2.0", id, error });
  else write({ jsonrpc: "2.0", id, result });
}

async function runtimeFor(
  params: RuntimeParams,
  currentPrompt?: string,
  modeTurn?: ModeTurnContext,
  admission?: ReportAdmission,
): Promise<DesktopAgentRuntime> {
  const sessionId = String(params.sessionId);
  const { mode, modeDefinition } = parseModeLaunchParams(params);
  if (!isCommandShellOption(params.commandShell) || !params.commandShell.available) {
    throw Object.assign(new Error("active command shell is invalid or unavailable"), {
      rpcCode: -32000,
      errorCode: "COMMAND_SHELL_INVALID",
    });
  }
  const providerInput = params.provider;
  const provider = withVendorAuth(sessionId, {
    ...providerInput,
    supportsReasoning: providerInput?.supportsReasoning === true,
    supportedThinkingLevels: normalizeSupportedThinkingLevels(
      providerInput?.supportedThinkingLevels,
      providerInput?.supportsReasoning === true,
    ),
  });
  const thinkingLevel = normalizeThinkingLevel(params.thinkingLevel);
  const pluginTools = params.pluginTools ?? [];
  const pluginSkills = params.pluginSkills ?? [];
  const trustedExtensions = params.trustedExtensions ?? [];
  const subagents = params.subagents ?? [];
  const subagentModelKeys = params.subagentModelKeys ?? [];
  const subagentProviders = Object.fromEntries(
    Object.entries(params.subagentProviders ?? {}).map(([key, pinned]) => [
      key,
      withVendorAuth(sessionId, pinned),
    ]),
  );
  if (
    !provider?.modelId ||
    (!provider.apiKey &&
      provider.authKind !== "none" &&
      provider.authKind !== OAUTH_AUTH_KIND)
  ) {
    throw Object.assign(new Error("model/provider not configured"), {
      rpcCode: -32000,
      errorCode: "MODEL_NOT_CONFIGURED",
    });
  }

  const existing = runtimes.get(sessionId);
  if (existing?.getStatus().isRunning) {
    throw Object.assign(new Error("session already has an active turn"), {
      rpcCode: -32000,
      errorCode: "AGENT_BUSY",
    });
  }
  const config = {
    mode,
    planTaskActive: params.planTaskActive === true,
    baseMode: params.baseMode,
    contextStrategy: params.contextStrategy,
    provider,
    thinkingLevel,
    pluginTools,
    pluginSkills,
    expert: params.expert,
    trustedExtensions,
    subagents,
    subagentProviders,
    subagentModelKeys,
    jevApiKey: params.jevApiKey,
    computerUseEnabled: params.computerUseEnabled === true,
    codemodeEnabled: mode === "ptc" ? !modeDefinition?.legacyPtc : acceptsCodemodePreference(mode) && params.codemodeEnabled === true,
    projectInstructions: params.projectInstructions,
    customSystemPrompt: params.customSystemPrompt,
    projectMemory: params.projectMemory,
    projectPath: params.projectPath,
    remoteWorkspace: params.remoteWorkspace,
    workspaceRoot: params.workspaceRoot,
    commandShell: params.commandShell,
  };
  // Name the first field that disagrees so a cache-invalidating rebuild can be
  // attributed to its cause (#1948) instead of surfacing only as a reset.
  const mismatch = existing?.firstMismatch(config) ?? null;
  const reusable = existing && mismatch === null ? existing : undefined;
  if (existing && !reusable) {
    console.error(
      `[runtime] rebuilding ${sessionId}: runtime config mismatch (${mismatch ?? "unknown"})`,
    );
    await existing.dispose({ keepSubagents: true });
    if (runtimes.get(sessionId) === existing) runtimes.delete(sessionId);
    admission?.check();
  }
  if (reusable) {
    reusable.setPluginSkills(pluginSkills);
    reusable.setCompactionSettings(params.compactionSettings);
    reusable.setInfiniteProviderRetry(params.infiniteProviderRetry === true);
    reusable.setProviderRetryRules(params.providerRetryRules);
    reusable.setBackgroundJobContinuationEnabled(params.backgroundJobContinuationEnabled === true);
    reusable.setFastMode(params.fastMode === true);
    reusable.setMode(mode, modeDefinition);
    return reusable;
  }

  const { history, compaction, checkpointAnchorIndex } = await restoreSessionHistory(hostProxy, sessionId, {
    currentPrompt,
    userMessageId: params.userMessageId,
    backgroundCompletionId: params.backgroundCompletion?.id,
    hostStartedTurn: Boolean(params.backgroundCompletion) || (modeTurn !== undefined && modeTurn.origin !== "user"),
    attachmentContext: {
      scratchDir: params.scratchDir,
      projectPath: params.remoteWorkspace ? undefined : params.projectPath,
      attachmentsDir: params.attachmentsDir,
      supportsVision: visionFromModelConfig(params.provider.modelConfig),
    },
  });
  admission?.check();
  const runtime = new DesktopAgentRuntime({
    host: hostProxy,
    subagentScheduler,
    ...(params.pluginModelContextEnabled === true ? {
      readPluginModelContext: (input, signal) => signal?.aborted
        ? Promise.resolve(undefined)
        : hostProxy.call("plugins.modelContext.read", input, 600),
    } : {}),
    sessionId,
    mode,
    planTaskActive: config.planTaskActive,
    baseMode: config.baseMode,
    modeDefinition,
    turnId: params.turnId,
    provider,
    commandShell: params.commandShell,
    thinkingLevel,
    infiniteProviderRetry: params.infiniteProviderRetry === true,
    providerRetryRules: params.providerRetryRules,
    backgroundJobContinuationEnabled: params.backgroundJobContinuationEnabled === true,
    fastMode: params.fastMode === true,
    jevApiKey: params.jevApiKey,
    computerUseEnabled: config.computerUseEnabled,
    codemodeEnabled: config.codemodeEnabled,
    history,
    compaction,
    checkpointAnchorIndex,
    // A restore without a compaction checkpoint returns every transcript row,
    // so the in-memory history is complete and resume/TaskList answer from
    // memory (issue #3111 A01–A03). A checkpoint trims everything before its
    // boundary, so archived paging — with its bounded restart — stays required.
    archivedHistory: compaction !== undefined,
    compactionSettings: params.compactionSettings,
    contextStrategy: config.contextStrategy,
    pluginTools,
    pluginSkills,
    expert: params.expert,
    trustedExtensions,
    subagents,
    subagentProviders,
    subagentModelKeys,
    projectPath: params.projectPath,
    remoteWorkspace: params.remoteWorkspace,
    workspaceRoot: params.workspaceRoot,
    customSystemPrompt: params.customSystemPrompt,
    projectInstructions: params.projectInstructions,
    projectMemory: params.projectMemory,
    scratchDir:
      typeof params.scratchDir === "string" && params.scratchDir
        ? params.scratchDir
        : undefined,
    visualizationsDir:
      typeof params.visualizationsDir === "string" && params.visualizationsDir
        ? params.visualizationsDir
        : undefined,
    onEvent: (envelope: AgentEventEnvelope) => notify("agent.event", envelope),
    onModelBindings: (providerIds, target) => {
      if (target) notify("agent.modelBindings", { sessionId, providerIds, ...target });
    },
    onDiagnostic: (diagnostic) => notify("agent.diagnostic", diagnostic),
  });
  runtimes.set(sessionId, runtime);
  if (trustedExtensions.length > 0 || provider.extensionAgentKey) extensionRuntimes.add(runtime);
  runtime.setCacheWarmingForeground(sessionId === cacheWarmingSessionId);
  runtime.setCacheWarmingEnabled(cacheWarmingEnabled);
  runtime.setCacheWarmingWaitAllowed(cacheWarmingWaitAllowed);
  // Load failures are diagnostics, never a failed prompt (spec 16 §4.4).
  await runtime.loadTrustedExtensions().catch(() => undefined);
  if (provider.extensionAgentKey) {
    const activated = await runtime.activateTrustedExtensionAgent(
      provider.extensionAgentKey,
      provider.modelId,
    );
    if (!activated) {
      throw Object.assign(new Error("plugin agent is not available"), {
        rpcCode: -32000,
        errorCode: "MODEL_NOT_CONFIGURED",
      });
    }
  }
  return runtime;
}

// Host notifications (permissions.request never reaches us — main forwards
// it to the renderer directly; re-emitting it here would duplicate the
// permission dialog delivery).

async function handle(method: string, params: any, admission?: ReportAdmission): Promise<unknown> {
  const schedulerDispatch = await dispatchSubagentSchedulerRpc(method, params ?? {}, subagentScheduler);
  if (schedulerDispatch.handled) return schedulerDispatch.result;
  switch (method) {
    case "sidecar.configure": {
      // Main owns host-core; sidecar only keeps config metadata.
      if (params && typeof params === "object" && "networkProxy" in params) {
        applyNodeNetworkProxy(
          normalizeNetworkProxy(params.networkProxy),
          process.env,
          typeof params.systemProxyRelayUrl === "string"
            ? params.systemProxyRelayUrl
            : undefined,
        );
      }
      return { ok: true, mode: "host-proxy" };
    }
    case "sidecar.health":
      // Retained runtimes may be idle. Never open a service or scan session
      // files just to decide whether quitting would interrupt work.
      return getSidecarHealth(runtimes, subagentScheduler, nativePiServiceFactory?.().hasActiveTurn() ?? false);
    case "native.session.list": {
      const service = await getNativePiService();
      return { sessions: await service.list({ projectPaths: nativeProjectPaths(params) }) };
    }
    case "native.session.search": {
      const service = await getNativePiService();
      return service.search(String(params?.query ?? ""), {
        projectPaths: nativeProjectPaths(params),
      });
    }
    case "native.session.get": {
      const service = await getNativePiService();
      return {
        session: service.detail(String(params.id ?? ""), {
          messageBefore: params.messageBefore,
          messageLimit: params.messageLimit,
          messageAround: params.messageAround,
          contentLimit: params.contentLimit,
        }),
      };
    }
    case "native.session.fork": {
      const service = await getNativePiService();
      return {
        session: service.fork({
          id: String(params.id ?? ""),
          title: typeof params.title === "string" ? params.title : undefined,
          throughMessageId:
            typeof params.throughMessageId === "string" ? params.throughMessageId : undefined,
        }),
      };
    }
    case "agent.testRuntimeIdentity": {
      return testRuntimeIdentity(String(params.sessionId ?? ""));
    }
    case "agent.testReleaseIdleRuntimes": {
      if (process.env.PI_DESKTOP_PLAN_UI_PROBE !== "1") {
        throw Object.assign(new Error("test runtime release RPC is unavailable"), { rpcCode: -32601 });
      }
      return { released: await idleRuntimes.release(0) };
    }
    case "agent.setCacheWarmingSession": {
      const sessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined;
      const wantsWait = params?.waitAllowed === true;
      const enabled = typeof params?.enabled === "boolean" ? params.enabled
        : cacheWarmingEnabled || wantsWait || sessionId !== undefined;
      const waitAllowed = enabled && wantsWait;
      const next = enabled ? sessionId : undefined;
      if (cacheWarmingEnabled !== enabled) {
        cacheWarmingEnabled = enabled;
        for (const runtime of runtimes.values()) runtime.setCacheWarmingEnabled(enabled);
      }
      if (cacheWarmingWaitAllowed !== waitAllowed) {
        cacheWarmingWaitAllowed = waitAllowed;
        for (const runtime of runtimes.values()) runtime.setCacheWarmingWaitAllowed(waitAllowed);
      }
      if (next !== cacheWarmingSessionId) {
        if (cacheWarmingSessionId) runtimes.get(cacheWarmingSessionId)?.setCacheWarmingForeground(false);
        cacheWarmingSessionId = next;
        if (next) runtimes.get(next)?.setCacheWarmingForeground(true);
      }
      return { ok: true };
    }
    case "agent.invalidateCacheWarming": {
      if (params?.all === true) {
        for (const runtime of runtimes.values()) runtime.invalidateCacheWarming();
      } else if (typeof params?.sessionId === "string") {
        runtimes.get(params.sessionId)?.invalidateCacheWarming();
      } else if (typeof params?.providerId === "string") {
        for (const runtime of runtimes.values()) runtime.invalidateCacheWarming(params.providerId);
      }
      return { ok: true };
    }
    case "agent.configureModel": {
      const runtime = runtimes.get(String(params?.sessionId ?? ""));
      if (!runtime || !params?.provider || typeof params.turnId !== "string") {
        throw new Error("Active Desktop runtime and model binding required");
      }
      return runtime.queueModelSelection({ turnId: params.turnId, version: params.version,
        provider: withVendorAuth(runtime.sessionId, params.provider),
        thinkingLevel: normalizeThinkingLevel(params.thinkingLevel), fastMode: params.fastMode === true });
    }
    case "agent.prompt": {
      const sessionId = String(params.sessionId);
      const content = String(params.content ?? "");
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        const service = await getNativePiService();
        return service.prompt(sessionId, content, (envelope) =>
          notify("native.agent.event", envelope),
          typeof params.userMessageId === "string" ? params.userMessageId : undefined,
        );
      }
      const turnId =
        typeof params.turnId === "string" && params.turnId.trim()
          ? params.turnId
          : randomUUID();
      const attachments = Array.isArray(params.attachments)
        ? (params.attachments as RuntimePromptAttachment[])
        : undefined;
      // Trusted run context from Electron main; a malformed one rejects the
      // prompt before any runtime is touched (ADR mode-definitions).
      const modeTurn = parseModePromptTurn(params.modeTurn, parseModeLaunchParams(params));
      admission?.check();
      const runtime = await idleRuntimes.during(sessionId, () => runtimeFor(params, content, modeTurn, admission));
      const userMessageId = typeof params.userMessageId === "string" && params.userMessageId ? params.userMessageId : undefined;
      // The per-turn permission ceiling (spec §7.3) is recorded on the
      // durable turn by host-core and enforced on every `tools.execute`; the
      // runtime carries no copy of it.
      const prompt: RuntimePrompt = {
        text: content,
        immediateSend: params.immediateSend === true,
        cacheWarmingEligible: params.cacheWarmingEligible === true,
        ...(params.backgroundCompletion ? { backgroundCompletion: params.backgroundCompletion } : {}),
        mcpServerIds: parseMcpServerIds(params.mcpServerIds),
        mcpToolNames: parseMcpToolNames(params.mcpToolNames),
        attachments,
        ...(params.sessionMessage ? { sessionMessage: params.sessionMessage as SessionMessageOrigin } : {}),
        ...(modeTurn ? { modeTurn } : {}),
      };
      admission?.dispatch();
      void idleRuntimes.during(sessionId, () => runtime.prompt(prompt, userMessageId, turnId)).catch((err) => {
        // Rejected-prompt path (pre-flight/transport failures). Streamed
        // provider errors surface via stopReason "error" and are classified
        // and emitted by the runtime itself.
        notify("agent.event", {
          sessionId,
          turnId,
          ts: Date.now(),
          event: {
            type: "error",
            error: classifiedRuntimeError(err),
          },
        });
      });
      return { accepted: true, turnId };
    }
    case "agent.steeringContext":
    case "agent.steer": {
      const runtime = runtimes.get(String(params.sessionId ?? ""));
      if (!runtime) {
        throw Object.assign(new Error("No active turn to steer"), { errorCode: "TURN_NOT_FOUND" });
      }
      const expectedTurnId = String(params.expectedTurnId ?? "");
      if (method === "agent.steeringContext") return runtime.steeringContext(expectedTurnId);
      const prompt: RuntimePrompt = {
        text: String(params.content ?? ""),
        attachments: Array.isArray(params.attachments) ? params.attachments : undefined,
        mcpServerIds: parseMcpServerIds(params.mcpServerIds),
        mcpToolNames: parseMcpToolNames(params.mcpToolNames),
      };
      if (prompt.attachments?.some(attachment => attachment.lineRange !== undefined)) {
        runtime.steeringContext(expectedTurnId);
        let resolved: RuntimePrompt;
        try {
          resolved = await runtime.resolveFileLineReferences(prompt);
        } catch {
          // Prefetch runs before any steering state is queued. Report a
          // refusal so the Host leaves the row for its turn boundary.
          return { accepted: false, turnId: expectedTurnId };
        }
        return runtime.steer(resolved, expectedTurnId, params.message);
      }
      return runtime.steer(
        prompt,
        expectedTurnId,
        params.message,
      );
    }
    case "agent.executeApprovedPlan": {
      const sessionId = String(params.sessionId ?? "");
      const turnId = String(params.turnId ?? "").trim();
      const execution = params.execution as PlanExecution | undefined;
      if (!sessionId || !turnId || !execution) {
        throw Object.assign(new Error("approved plan execution parameters required"), {
          errorCode: "PLAN_EXECUTION_NOT_FOUND",
        });
      }
      const mode = params.mode === "ptc" ? "ptc" : "agent";
      const runtime = await idleRuntimes.during(sessionId, () => runtimeFor({
        ...params, sessionId, mode, modeDefinition: undefined, planTaskActive: false, turnId,
      }));
      void idleRuntimes.during(sessionId, () => runtime.executeApprovedPlan(execution, turnId)).catch((err) => {
        notify("agent.event", {
          sessionId,
          turnId,
          ts: Date.now(),
          event: {
            type: "error",
            error: classifiedRuntimeError(err),
          },
        });
      });
      return { accepted: true, turnId };
    }
    case "agent.compact": {
      await idleRuntimes.during(String(params.sessionId), async () => (await runtimeFor(params)).compactManually());
      return { accepted: true };
    }
    case "agent.abort": {
      const sessionId = String(params.sessionId);
      const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
      const scope = params.scope === "all" ? "all" : "turn";
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        return (await getNativePiService()).abort(sessionId, turnId);
      }
      const runtime = runtimes.get(sessionId);
      if (scope === "all") {
        await hostProxy.call("plans.abort", { sessionId, ...(turnId ? { turnId } : {}) }).catch(() => undefined);
        if (runtime && runtimes.get(sessionId) === runtime) {
          await runtime.abort();
        }
        await subagentScheduler.stop(sessionId, undefined, { suppressDelivery: true });
        return { ok: true };
      }
      if (!matchesExpectedTurnId(runtime?.getStatus().currentTurnId, turnId)) return { ok: false, aborted: false };
      await hostProxy.call("plans.abort", { sessionId, ...(turnId ? { turnId } : {}) }).catch(() => undefined);
      if (runtime && runtimes.get(sessionId) === runtime && matchesExpectedTurnId(runtime.getStatus().currentTurnId, turnId)) {
        await runtime.abort();
      }
      return { ok: true };
    }
    case "agent.stop": {
      const sessionId = String(params.sessionId);
      const turnId = typeof params.turnId === "string" ? params.turnId : undefined;
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        return (await getNativePiService()).abort(sessionId, turnId);
      }
      const runtime = runtimes.get(sessionId);
      if (!matchesExpectedTurnId(runtime?.getStatus().currentTurnId, turnId)) {
        return { requested: false };
      }
      return runtime?.requestGracefulStop() ?? { requested: false };
    }
    case "asktool.resolve": {
      const sessionId = String(params.sessionId ?? "");
      const runtime = runtimes.get(sessionId);
      if (!runtime) {
        throw Object.assign(new Error("runtime not found for asktool request"), {
          errorCode: "ASKTOOL_NOT_FOUND",
        });
      }
      return runtime.resolveAskTool(params as AskToolResolution);
    }
    case "extensions.command.run": {
      const sessionId = String(params.sessionId ?? "");
      const runtime = runtimes.get(sessionId);
      if (!runtime) {
        throw Object.assign(new Error("runtime not found for session"), {
          rpcCode: -32000,
          errorCode: "RUNTIME_NOT_FOUND",
        });
      }
      return runtime.runTrustedExtensionCommand(
        String(params.name ?? ""),
        String(params.args ?? ""),
      );
    }
    case "agent.modeTurnNotice": {
      const runtime = runtimes.get(String(params.sessionId ?? ""));
      return runtime?.modeTurnNotice(parseModeTurnNotice(params)) ?? { applied: false };
    }
    case "agent.getStatus": {
      const sessionId = String(params.sessionId);
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        return (await getNativePiService()).status(sessionId);
      }
      const runtime = runtimes.get(sessionId);
      return {
        status: runtime?.getStatus() ?? {
          sessionId,
          isRunning: false,
          activeSubagentCount: subagentScheduler.activeCount(sessionId),
          pendingToolConfirmations: 0,
        },
      };
    }
    case "agent.disposeSession": {
      const sessionId = String(params.sessionId);
      if (sessionId.startsWith(NATIVE_PI_SESSION_PREFIX)) {
        (await getNativePiService()).dispose(sessionId);
        return { ok: true };
      }
      await subagentScheduler.disposeSession(sessionId);
      const runtime = runtimes.get(sessionId);
      if (runtime) {
        await runtime.dispose();
        runtimes.delete(sessionId);
      } else cleanupSessionResources(sessionId); // An idle release kept the provider state.
      return { ok: true };
    }
    default:
      throw Object.assign(new Error(`method not found: ${method}`), {
        rpcCode: -32601,
      });
  }
}

readNdjsonLines(process.stdin, async (line) => {
  if (!line.trim()) return;
  let msg: any;
  try {
    msg = JSON.parse(line);
  } catch {
    process.stderr.write(
      `[agent-sidecar] Invalid NDJSON frame (${Buffer.byteLength(line, "utf8")} bytes)\n`,
    );
    return;
  }
  // Responses to host.proxy requests from parent
  if (hostProxy.handleParentMessage(msg)) return;

  if (!msg.method || msg.id === undefined) return;
  const admission = ReportAdmission.receive(msg.method, msg.params ?? {});
  try {
    const result = await handle(msg.method, msg.params ?? {}, admission);
    respond(msg.id, result);
  } catch (err: any) {
    // Restore validation can fail before a runtime/stream exists. Preserve its
    // safe provenance in the existing RPC error data instead of flattening it.
    const local = readLocalRequestErrorDetails(err) ? classifyAgentError(err) : undefined;
    respond(msg.id, undefined, {
      code: err.rpcCode ?? -32000,
      message: local?.message ?? (err instanceof Error ? err.message : String(err)),
      data: {
        ...(local ? { errorCode: local.code, retriable: local.retriable, details: local.details }
          : { errorCode: err.errorCode ?? "INTERNAL" }),
        ...(admission && !admission.dispatched ? { promptAccepted: false } : {}),
      },
    });
  } finally {
    admission?.release();
  }
});

// A rejected promise nobody awaits (a stray async event handler, a background
// host call) must not take every session's runtime down with it: Node's
// default for `unhandledRejection` is to exit the process. Log and carry on;
// the affected session surfaces its own error through the normal event path.
process.on("exit", () => {
  nativePiServiceFactory?.().disposeAll();
});

process.on("unhandledRejection", (reason) => {
  const detail =
    reason instanceof Error
      ? `${reason.name}: ${reason.message}${reason.stack ? `\n${reason.stack}` : ""}`
      : String(reason);
  process.stderr.write(`[agent-sidecar] unhandled promise rejection: ${detail}\n`);
});

const bootProxy = process.env.PI_DESKTOP_PROXY_JSON;
if (bootProxy) {
  try {
    applyNodeNetworkProxy(normalizeNetworkProxy(JSON.parse(bootProxy)));
  } catch {
    // Invalid boot payload is ignored; sidecar.configure will replace it.
  }
}
// The default TLS context is configured before any provider request can be
// issued, so the merged CA set covers every transport this sidecar builds.
applyAdditiveDefaultCaCertificates();
process.stderr.write("[agent-sidecar] ready (host-proxy mode)\n");
