/**
 * On-demand Session Expert instance manager & idle lifecycle controller (D3, D6, D8).
 *
 * - Zero processes are launched while browsing history: an Expert instance is
 *   activated only when a session actually sends a message or executes a check/tool.
 * - Per-session async mutex serializes activate/deactivate transitions cleanly.
 * - Warm switch across Agent <-> PTC reuses the live instance & private MCP connections.
 * - Idle instances auto-deactivate after `idleTimeoutMs` (default 5 min) once idle.
 * - Unloading/disabling a plugin evicts its cached instances, cancels in-flight
 *   work, closes private MCP clients, and cancels pending confirmations immediately.
 * - Enforces per-role access control (`main` vs named local subagent) on every
 *   private tool/skill invocation, Plan-mode `planSafeActions`, strict `beforeTurnFinish`
 *   decision schemas, and instance-generation `ptcBinding` tokens.
 */
import { randomUUID } from "node:crypto";
import { parseNetDomains, type PluginNetEgressGrant } from "@pi-desktop/plugin-sdk";
import type {
  BeforeTurnFinishContext,
  BeforeTurnFinishDecision,
} from "@pi-desktop/shared";
import type { Logger } from "../logger";
import type { LoadedSkillDocument } from "../skill-document";
import { validateBeforeTurnFinishDecision } from "./expert-decision-validation";
import type { ExpertMcpManager } from "./expert-mcp-manager";
import {
  MAX_PROMPT_BYTES,
  readBoundedUtf8File,
  type AssembledExpertResources,
  type ResolvedExpertDefinition,
} from "./expert-registry";

export const DEFAULT_EXPERT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const LEGACY_TURN_KEY = "__legacy__";

export type ActiveExpertInstance = {
  sessionId: string;
  pluginId: string;
  expertId: string;
  version: string;
  generation: string;
  workspacePath?: string;
  resources: AssembledExpertResources;
  activeTurnIds: Set<string>;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
};

export type ExpertInstanceManagerDeps = {
  callPluginExpert: (
    pluginId: string,
    method: "expert.activate" | "expert.deactivate" | "expert.executeTool" | "expert.beforeTurnFinish",
    payload: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  mcp?: ExpertMcpManager;
  getPluginSettings?: (pluginId: string) => Promise<Record<string, unknown>>;
  onSessionEvicted?: (sessionId: string) => void;
  dataDir?: string;
  idleTimeoutMs?: number;
  logger?: Logger;
};

export function createExpertInstanceManager(deps: ExpertInstanceManagerDeps) {
  const idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_EXPERT_IDLE_TIMEOUT_MS;
  const instances = new Map<string, ActiveExpertInstance>();
  const inFlightControllers = new Map<string, Set<{ controller: AbortController; kind: "check" | "tool" }>>();
  const sessionLocks = new Map<string, Promise<void>>();
  const pluginEvictEpoch = new Map<string, number>();
  const activeStateTokens = new Map<string, { pluginId: string; sessionId: string }>();

  function runSerialized<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = sessionLocks.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    sessionLocks.set(sessionId, tail);
    void tail.finally(() => {
      if (sessionLocks.get(sessionId) === tail) {
        sessionLocks.delete(sessionId);
      }
    });
    return next;
  }

  async function invokePluginExpert(
    pluginId: string,
    sessionId: string,
    method: "expert.activate" | "expert.deactivate" | "expert.executeTool" | "expert.beforeTurnFinish",
    payload: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const stateToken = randomUUID();
    activeStateTokens.set(stateToken, { pluginId, sessionId });
    try {
      return await deps.callPluginExpert(
        pluginId,
        method,
        {
          ...payload,
          stateToken,
          ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
        },
        timeoutMs,
        signal,
      );
    } finally {
      activeStateTokens.delete(stateToken);
    }
  }

  function verifyStateInvocation(
    pluginId: string,
    stateToken: string,
    claimedSessionId: string,
  ): string | null {
    if (!stateToken) return null;
    const entry = activeStateTokens.get(stateToken);
    if (!entry) return null;
    if (entry.pluginId !== pluginId || entry.sessionId !== claimedSessionId) return null;
    return entry.sessionId;
  }

  function trackInFlight(
    sessionId: string,
    kind: "check" | "tool",
    callerSignal?: AbortSignal,
  ): { signal: AbortSignal; release: () => void } {
    const controller = new AbortController();
    const entry = { controller, kind };
    let set = inFlightControllers.get(sessionId);
    if (!set) {
      set = new Set();
      inFlightControllers.set(sessionId, set);
    }
    set.add(entry);
    const onCallerAbort = () => controller.abort();
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    return {
      signal: controller.signal,
      release: () => {
        callerSignal?.removeEventListener("abort", onCallerAbort);
        const cur = inFlightControllers.get(sessionId);
        if (cur) {
          cur.delete(entry);
          if (cur.size === 0) inFlightControllers.delete(sessionId);
        }
      },
    };
  }

  function cancelChecks(sessionId: string): void {
    const cur = inFlightControllers.get(sessionId);
    if (!cur) return;
    for (const entry of [...cur]) {
      if (entry.kind === "check") {
        cur.delete(entry);
        entry.controller.abort();
      }
    }
    if (cur.size === 0) inFlightControllers.delete(sessionId);
  }

  function cancelInFlight(sessionId: string): void {
    const cur = inFlightControllers.get(sessionId);
    if (cur) {
      inFlightControllers.delete(sessionId);
      for (const entry of cur) entry.controller.abort();
    }
    deps.mcp?.cancelSessionCalls(sessionId);
  }

  function clearIdleTimer(instance: ActiveExpertInstance): void {
    if (instance.idleTimer) {
      clearTimeout(instance.idleTimer);
      instance.idleTimer = undefined;
    }
  }

  function scheduleIdleRelease(instance: ActiveExpertInstance): void {
    clearIdleTimer(instance);
    if (instance.activeTurnIds.size > 0) return;
    instance.idleTimer = setTimeout(() => {
      if (instances.get(instance.sessionId) === instance && instance.activeTurnIds.size === 0) {
        void deactivateSession(instance.sessionId);
      }
    }, idleTimeoutMs);
    instance.idleTimer.unref?.();
  }

  async function deactivateSessionUnlocked(sessionId: string): Promise<void> {
    cancelInFlight(sessionId);
    const existing = instances.get(sessionId);
    if (!existing) return;
    clearIdleTimer(existing);
    // Synchronously detach BEFORE any await so concurrent activations or tool
    // calls never observe or accidentally delete a newer instance.
    instances.delete(sessionId);
    deps.mcp?.closeForSession(sessionId, existing.generation);
    try {
      if (existing.resources.entry) {
        await invokePluginExpert(
          existing.pluginId,
          sessionId,
          "expert.deactivate",
          {
            sessionId,
            pluginId: existing.pluginId,
            expertId: existing.expertId,
            version: existing.version,
            entry: existing.resources.entry,
            workspacePath: existing.workspacePath,
          },
          5_000,
        );
      }
    } catch {
      // Best-effort teardown when plugin already unloaded or timed out.
    }
  }

  async function deactivateSession(sessionId: string): Promise<void> {
    deps.mcp?.closeForSession(sessionId);
    return runSerialized(sessionId, () => deactivateSessionUnlocked(sessionId));
  }

  async function activateForSession(
    sessionId: string,
    resolved: ResolvedExpertDefinition,
    assemble: (generation: string) => Promise<AssembledExpertResources>,
    workspacePath?: string,
  ): Promise<ActiveExpertInstance> {
    return runSerialized(sessionId, async () => {
      const existing = instances.get(sessionId);
      if (
        existing &&
        existing.pluginId === resolved.resolution.pluginId &&
        existing.expertId === resolved.resolution.expertId &&
        existing.version === resolved.resolution.version &&
        existing.workspacePath === workspacePath
      ) {
        existing.lastUsedAt = Date.now();
        if (existing.activeTurnIds.size === 0) {
          scheduleIdleRelease(existing);
        } else {
          clearIdleTimer(existing);
        }
        return existing;
      }

      if (existing) {
        await deactivateSessionUnlocked(sessionId);
      }

      const pluginId = resolved.resolution.pluginId;
      const startEpoch = pluginEvictEpoch.get(pluginId) ?? 0;
      const generation = randomUUID();
      const resources = await assemble(generation);

      if ((pluginEvictEpoch.get(pluginId) ?? 0) !== startEpoch) {
        throw Object.assign(new Error(`Expert plugin "${pluginId}" was unloaded during activation`), {
          errorCode: "EXPERT_UNAVAILABLE",
        });
      }

      const instance: ActiveExpertInstance = {
        sessionId,
        pluginId: resources.pluginId,
        expertId: resources.expertId,
        version: resources.version,
        generation,
        workspacePath,
        resources,
        activeTurnIds: new Set<string>(),
        lastUsedAt: Date.now(),
      };

      // Register ownership before invoking `onActivate` so `ctx.state.*` calls
      // inside `onActivate` pass session-ownership verification.
      instances.set(sessionId, instance);

      if (resources.entry) {
        try {
          await invokePluginExpert(
            resources.pluginId,
            sessionId,
            "expert.activate",
            {
              sessionId,
              pluginId: resources.pluginId,
              expertId: resources.expertId,
              version: resources.version,
              entry: resources.entry,
              workspacePath,
            },
            15_000,
          );
        } catch (error) {
          if (instances.get(sessionId) === instance) {
            instances.delete(sessionId);
          }
          throw error;
        }
      }

      if (instances.get(sessionId) !== instance || (pluginEvictEpoch.get(pluginId) ?? 0) !== startEpoch) {
        if (instances.get(sessionId) === instance) instances.delete(sessionId);
        throw Object.assign(new Error(`Expert plugin "${pluginId}" was evicted during activation`), {
          errorCode: "EXPERT_UNAVAILABLE",
        });
      }

      if (deps.mcp) {
        if (resources.privateMcpServers.length > 0) {
          const settings = (await deps.getPluginSettings?.(resources.pluginId).catch(() => ({}))) ?? {};
          const parsedDomains = parseNetDomains(resolved.plugin.manifest.net?.domains);
          const netGrant: PluginNetEgressGrant = {
            domains: parsedDomains.ok ? (parsedDomains.domains ?? []) : [],
            anyHost: resolved.plugin.permissions.has("net.anyHost"),
          };
          await deps.mcp.connectForInstance({
            sessionId,
            pluginId: resources.pluginId,
            expertId: resources.expertId,
            version: resources.version,
            generation,
            rootPath: resolved.plugin.path,
            servers: resources.privateMcpServers,
            roles: resources.roles,
            localSubagents: resources.localSubagents,
            netGrant,
            settings,
          });
        } else {
          deps.mcp.closeForSession(sessionId);
        }
      }

      if (instances.get(sessionId) !== instance || (pluginEvictEpoch.get(pluginId) ?? 0) !== startEpoch) {
        deps.mcp?.closeForSession(sessionId, generation);
        if (instances.get(sessionId) === instance) instances.delete(sessionId);
        throw Object.assign(new Error(`Expert plugin "${pluginId}" was evicted during MCP setup`), {
          errorCode: "EXPERT_UNAVAILABLE",
        });
      }

      if (instance.activeTurnIds.size === 0) {
        scheduleIdleRelease(instance);
      }
      return instance;
    });
  }

  function markTurnStarted(sessionId: string, turnId?: string): void {
    const instance = instances.get(sessionId);
    if (!instance) return;
    clearIdleTimer(instance);
    instance.activeTurnIds.add(turnId?.trim() || LEGACY_TURN_KEY);
    instance.lastUsedAt = Date.now();
  }

  function markTurnEnded(sessionId: string, turnId?: string): void {
    const instance = instances.get(sessionId);
    if (!instance) return;
    const key = turnId?.trim();
    if (key) {
      instance.activeTurnIds.delete(key);
    } else if (instance.activeTurnIds.has(LEGACY_TURN_KEY)) {
      instance.activeTurnIds.delete(LEGACY_TURN_KEY);
    } else {
      instance.activeTurnIds.clear();
    }
    instance.lastUsedAt = Date.now();
    if (instance.activeTurnIds.size === 0) {
      scheduleIdleRelease(instance);
    }
  }

  function getActive(sessionId: string): ActiveExpertInstance | undefined {
    return instances.get(sessionId);
  }

  /** Called when a plugin is unloaded or disabled so stale instances are evicted immediately. */
  async function evictPlugin(pluginId: string): Promise<void> {
    pluginEvictEpoch.set(pluginId, (pluginEvictEpoch.get(pluginId) ?? 0) + 1);
    const matching = [...instances.values()].filter((inst) => inst.pluginId === pluginId);
    for (const [token, entry] of [...activeStateTokens.entries()]) {
      if (entry.pluginId === pluginId) activeStateTokens.delete(token);
    }
    for (const inst of matching) {
      cancelInFlight(inst.sessionId);
      clearIdleTimer(inst);
      instances.delete(inst.sessionId);
    }
    deps.mcp?.closeForPlugin(pluginId);
    for (const inst of matching) {
      deps.onSessionEvicted?.(inst.sessionId);
    }
  }

  function hasPrivateTool(sessionId: string, toolName: string): boolean {
    const instance = instances.get(sessionId);
    return Boolean(instance?.resources.privateTools.some((t) => t.fullName === toolName));
  }

  /**
   * Execute an Expert private tool with strict session ownership, role grant
   * verification, Plan-mode `planSafeActions`, and instance-generation `ptcBinding` validation.
   */
  async function executePrivateTool(input: {
    sessionId: string;
    toolName: string;
    args: Record<string, unknown>;
    role?: string;
    ptcBinding?: string;
    bound?: boolean;
    mode?: string;
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; content: unknown; isError?: boolean; errorCode?: string }> {
    const instance = instances.get(input.sessionId);
    if (!instance) {
      return {
        ok: false,
        isError: true,
        errorCode: "EXPERT_UNAVAILABLE",
        content: { error: "No active Expert instance for this session" },
      };
    }

    // Strict wire-name match only (never bare tool name).
    const tool = instance.resources.privateTools.find(
      (candidate) => candidate.fullName === input.toolName,
    );
    if (!tool) {
      return {
        ok: false,
        isError: true,
        errorCode: "TOOL_NOT_FOUND",
        content: { error: `Expert private tool not found: ${input.toolName}` },
      };
    }

    // Fail-closed PTC binding check when called from PTC sandbox.
    if (input.bound && !input.ptcBinding) {
      return {
        ok: false,
        isError: true,
        errorCode: "TOOL_NOT_FOUND",
        content: { error: `Missing PTC binding for expert tool: ${tool.name}` },
      };
    }
    if (input.ptcBinding !== undefined) {
      if (!tool.ptcBinding || input.ptcBinding !== tool.ptcBinding) {
        return {
          ok: false,
          isError: true,
          errorCode: "TOOL_NOT_FOUND",
          content: { error: `Stale or invalid PTC binding for expert tool: ${tool.name}` },
        };
      }
    }

    // Strict per-role access control (D7): undeclared roles and prototype keys are refused.
    const roleName = input.role?.trim() || "main";
    const roleGrant = Object.hasOwn(instance.resources.roles, roleName)
      ? instance.resources.roles[roleName]
      : undefined;
    if (!roleGrant || !roleGrant.tools.includes(tool.name)) {
      return {
        ok: false,
        isError: true,
        errorCode: "PERMISSION_DENIED",
        content: { error: `Role "${roleName}" is not granted Expert private tool "${tool.name}"` },
      };
    }

    // Plan mode action allowlist (`planSafeActions`).
    if (input.mode === "plan") {
      const safeActions = tool.planSafeActions;
      const requestedAction =
        input.args && typeof input.args === "object" && !Array.isArray(input.args)
          ? (input.args as { action?: unknown }).action
          : undefined;
      if (
        !safeActions?.length ||
        typeof requestedAction !== "string" ||
        !safeActions.includes(requestedAction)
      ) {
        return {
          ok: false,
          isError: true,
          errorCode: "PLUGIN_DISABLED_IN_PLAN",
          content: {
            error: safeActions?.length
              ? `Expert private tool "${tool.name}" action "${String(requestedAction ?? "")}" is not allowed in Plan mode`
              : `Expert private tool "${tool.name}" is unavailable in Plan mode`,
          },
        };
      }
    }

    if (!instance.resources.entry) {
      return {
        ok: false,
        isError: true,
        errorCode: "TOOL_FAILED",
        content: { error: `Expert ${instance.expertId}@${instance.version} has no runtime entry module` },
      };
    }

    instance.lastUsedAt = Date.now();
    const tracked = trackInFlight(instance.sessionId, "tool", input.signal);
    try {
      const value = await invokePluginExpert(
        instance.pluginId,
        instance.sessionId,
        "expert.executeTool",
        {
          sessionId: instance.sessionId,
          pluginId: instance.pluginId,
          expertId: instance.expertId,
          version: instance.version,
          entry: instance.resources.entry,
          workspacePath: instance.workspacePath,
          toolName: tool.name,
          args: input.args ?? {},
        },
        60_000,
        tracked.signal,
      );
      return { ok: true, content: value ?? null };
    } catch (error) {
      const errObj = error as { code?: string; errorCode?: string; message?: string };
      return {
        ok: false,
        isError: true,
        errorCode: errObj?.code || errObj?.errorCode || "TOOL_FAILED",
        content: { error: errObj?.message || String(error) },
      };
    } finally {
      tracked.release();
    }
  }

  /** Load an Expert-private Skill body with role-scoped visibility enforcement. */
  async function loadExpertSkillBody(
    skillId: string,
    sessionId: string,
    role?: string,
  ): Promise<LoadedSkillDocument | null> {
    if (!skillId.startsWith("expert:")) return null;
    const instance = instances.get(sessionId);
    if (!instance) {
      throw Object.assign(new Error(`Expert skill unavailable: ${skillId}`), {
        errorCode: "EXPERT_UNAVAILABLE",
      });
    }
    const skill = instance.resources.skills.find((s) => s.id === skillId);
    if (!skill) {
      throw Object.assign(new Error(`Expert skill not found in active session: ${skillId}`), {
        errorCode: "NOT_FOUND",
      });
    }
    const roleName = role?.trim() || "main";
    const roleGrant = Object.hasOwn(instance.resources.roles, roleName)
      ? instance.resources.roles[roleName]
      : undefined;
    if (!roleGrant || !roleGrant.skills.includes(skill.relativePath)) {
      throw Object.assign(
        new Error(`Role "${roleName}" is not granted Expert skill "${skill.name}"`),
        { errorCode: "PERMISSION_DENIED" },
      );
    }
    const body = await readBoundedUtf8File(skill.filePath, MAX_PROMPT_BYTES);
    return {
      id: skill.id,
      name: skill.name,
      body,
      location: skill.filePath,
    };
  }

  /** Execute one `beforeTurnFinish` check hook in the Expert's plugin worker. */
  async function runBeforeTurnFinish(
    context: BeforeTurnFinishContext,
    signal?: AbortSignal,
  ): Promise<BeforeTurnFinishDecision> {
    const instance = instances.get(context.sessionId);
    if (!instance) {
      throw Object.assign(new Error("No active Expert instance for beforeTurnFinish"), {
        errorCode: "EXPERT_UNAVAILABLE",
      });
    }
    const checkSpec = instance.resources.checks.find((c) => c.id === context.checkId);
    if (!checkSpec) {
      return { action: "accept" };
    }
    if (!instance.resources.entry) {
      return { action: "accept" };
    }
    const timeoutMs = Math.max(1_000, Math.min(checkSpec.timeoutMs ?? 30_000, 120_000));
    instance.lastUsedAt = Date.now();
    const tracked = trackInFlight(instance.sessionId, "check", signal);
    let raw: unknown;
    try {
      raw = await invokePluginExpert(
        instance.pluginId,
        instance.sessionId,
        "expert.beforeTurnFinish",
        {
          sessionId: instance.sessionId,
          pluginId: instance.pluginId,
          expertId: instance.expertId,
          version: instance.version,
          entry: instance.resources.entry,
          workspacePath: instance.workspacePath,
          context,
        },
        timeoutMs,
        tracked.signal,
      );
    } finally {
      tracked.release();
    }

    return validateBeforeTurnFinishDecision(raw, context.checkId);
  }

  async function disposeAll(): Promise<void> {
    const sessionIds = [...instances.keys()];
    deps.mcp?.dispose();
    await Promise.all(sessionIds.map((id) => deactivateSession(id)));
  }

  return {
    activateForSession,
    deactivateSession,
    cancelChecks,
    cancelInFlight,
    markTurnStarted,
    markTurnEnded,
    getActive,
    hasPrivateTool,
    evictPlugin,
    verifyStateInvocation,
    executePrivateTool,
    loadExpertSkillBody,
    runBeforeTurnFinish,
    disposeAll,
  };
}

export type ExpertInstanceManager = ReturnType<typeof createExpertInstanceManager>;
