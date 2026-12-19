/**
 * On-demand Session Expert instance manager & idle lifecycle controller (D3, D6, D8).
 *
 * - Zero processes are launched while browsing history: an Expert instance is
 *   activated only when a session actually sends a message or executes a check/tool.
 * - Idle instances auto-deactivate after `idleTimeoutMs` (default 5 min) once idle.
 * - Unloading/disabling a plugin evicts its cached instances immediately.
 * - Enforces per-role access control (`main` vs named local subagent) on every
 *   private tool invocation and validates instance-generation `ptcBinding` tokens.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Logger } from "../logger";
import type {
  BeforeTurnFinishContext,
  BeforeTurnFinishDecision,
} from "@pi-desktop/shared";
import type {
  AssembledExpertResources,
  ResolvedExpertDefinition,
} from "./expert-registry";
import type { LoadedSkillDocument } from "../skill-document";

export const DEFAULT_EXPERT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

export type ActiveExpertInstance = {
  sessionId: string;
  pluginId: string;
  expertId: string;
  version: string;
  generation: string;
  includePtc: boolean;
  workspacePath?: string;
  resources: AssembledExpertResources;
  activeTurns: number;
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
  idleTimeoutMs?: number;
  logger?: Logger;
};

export function createExpertInstanceManager(deps: ExpertInstanceManagerDeps) {
  const idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_EXPERT_IDLE_TIMEOUT_MS;
  const instances = new Map<string, ActiveExpertInstance>();
  const inFlightControllers = new Map<string, Set<AbortController>>();

  function trackInFlight(sessionId: string, callerSignal?: AbortSignal): { signal: AbortSignal; release: () => void } {
    const controller = new AbortController();
    let set = inFlightControllers.get(sessionId);
    if (!set) {
      set = new Set();
      inFlightControllers.set(sessionId, set);
    }
    set.add(controller);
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
          cur.delete(controller);
          if (cur.size === 0) inFlightControllers.delete(sessionId);
        }
      },
    };
  }

  function cancelInFlight(sessionId: string): void {
    const cur = inFlightControllers.get(sessionId);
    if (!cur) return;
    inFlightControllers.delete(sessionId);
    for (const controller of cur) controller.abort();
  }

  function clearIdleTimer(instance: ActiveExpertInstance): void {
    if (instance.idleTimer) {
      clearTimeout(instance.idleTimer);
      instance.idleTimer = undefined;
    }
  }

  function scheduleIdleRelease(instance: ActiveExpertInstance): void {
    clearIdleTimer(instance);
    if (instance.activeTurns > 0) return;
    instance.idleTimer = setTimeout(() => {
      if (instances.get(instance.sessionId) === instance && instance.activeTurns === 0) {
        void deactivateSession(instance.sessionId);
      }
    }, idleTimeoutMs);
    instance.idleTimer.unref?.();
  }

  async function deactivateSession(sessionId: string): Promise<void> {
    cancelInFlight(sessionId);
    const existing = instances.get(sessionId);
    if (!existing) return;
    clearIdleTimer(existing);
    try {
      if (existing.resources.entry) {
        await deps.callPluginExpert(
          existing.pluginId,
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
    } finally {
      if (instances.get(sessionId) === existing) {
        instances.delete(sessionId);
      }
    }
  }

  async function activateForSession(
    sessionId: string,
    resolved: ResolvedExpertDefinition,
    assemble: (generation: string) => Promise<AssembledExpertResources>,
    workspacePath?: string,
    includePtc = false,
  ): Promise<ActiveExpertInstance> {
    const existing = instances.get(sessionId);
    if (
      existing &&
      existing.pluginId === resolved.resolution.pluginId &&
      existing.expertId === resolved.resolution.expertId &&
      existing.version === resolved.resolution.version &&
      existing.workspacePath === workspacePath &&
      existing.includePtc === includePtc
    ) {
      clearIdleTimer(existing);
      existing.lastUsedAt = Date.now();
      return existing;
    }

    if (existing) {
      await deactivateSession(sessionId);
    }

    const generation = randomUUID();
    const resources = await assemble(generation);
    const instance: ActiveExpertInstance = {
      sessionId,
      pluginId: resources.pluginId,
      expertId: resources.expertId,
      version: resources.version,
      generation,
      includePtc,
      workspacePath,
      resources,
      activeTurns: 0,
      lastUsedAt: Date.now(),
    };
    // Register ownership before invoking `onActivate` so `ctx.state.*` calls
    // inside `onActivate` pass session-ownership verification.
    instances.set(sessionId, instance);
    if (resources.entry) {
      try {
        await deps.callPluginExpert(
          resources.pluginId,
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
    return instance;
  }

  function markTurnStarted(sessionId: string): void {
    const instance = instances.get(sessionId);
    if (!instance) return;
    clearIdleTimer(instance);
    instance.activeTurns += 1;
    instance.lastUsedAt = Date.now();
  }

  function markTurnEnded(sessionId: string): void {
    const instance = instances.get(sessionId);
    if (!instance) return;
    instance.activeTurns = Math.max(0, instance.activeTurns - 1);
    instance.lastUsedAt = Date.now();
    if (instance.activeTurns === 0) {
      scheduleIdleRelease(instance);
    }
  }

  function getActive(sessionId: string): ActiveExpertInstance | undefined {
    return instances.get(sessionId);
  }

  /** Called when a plugin is unloaded or disabled so stale instances are evicted immediately. */
  async function evictPlugin(pluginId: string): Promise<void> {
    const matching = [...instances.values()].filter((inst) => inst.pluginId === pluginId);
    for (const inst of matching) {
      clearIdleTimer(inst);
      instances.delete(inst.sessionId);
    }
  }

  /**
   * Execute an Expert private tool with strict session ownership, role grant
   * verification, and instance-generation `ptcBinding` validation.
   */
  async function executePrivateTool(input: {
    sessionId: string;
    toolName: string;
    args: Record<string, unknown>;
    role?: string;
    ptcBinding?: string;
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

    const tool = instance.resources.privateTools.find(
      (candidate) => candidate.fullName === input.toolName || candidate.name === input.toolName,
    );
    if (!tool) {
      return {
        ok: false,
        isError: true,
        errorCode: "TOOL_NOT_FOUND",
        content: { error: `Expert private tool not found: ${input.toolName}` },
      };
    }

    // PTC binding check: when called from PTC sandbox, binding must match this exact Expert instance generation.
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

    // Strict per-role access control (D7): undeclared roles cannot call private tools.
    const roleName = input.role?.trim() || "main";
    const roleGrant = instance.resources.roles[roleName];
    if (!roleGrant || !roleGrant.tools.includes(tool.name)) {
      return {
        ok: false,
        isError: true,
        errorCode: "PERMISSION_DENIED",
        content: { error: `Role "${roleName}" is not granted Expert private tool "${tool.name}"` },
      };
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
    const tracked = trackInFlight(instance.sessionId, input.signal);
    try {
      const value = await deps.callPluginExpert(
        instance.pluginId,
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
    const roleGrant = instance.resources.roles[roleName];
    if (!roleGrant || !roleGrant.skills.includes(skill.relativePath)) {
      throw Object.assign(
        new Error(`Role "${roleName}" is not granted Expert skill "${skill.name}"`),
        { errorCode: "PERMISSION_DENIED" },
      );
    }
    const body = await readFile(skill.filePath, "utf8");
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
    const tracked = trackInFlight(instance.sessionId, signal);
    let raw: BeforeTurnFinishDecision | null | undefined;
    try {
      raw = (await deps.callPluginExpert(
        instance.pluginId,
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
      )) as BeforeTurnFinishDecision | null | undefined;
    } finally {
      tracked.release();
    }

    if (!raw || typeof raw !== "object" || !("action" in raw)) {
      throw Object.assign(new Error(`Expert check "${context.checkId}" returned invalid decision`), {
        errorCode: "EXPERT_CHECK_FAILED",
      });
    }
    return raw;
  }

  async function disposeAll(): Promise<void> {
    const sessionIds = [...instances.keys()];
    await Promise.all(sessionIds.map((id) => deactivateSession(id)));
  }

  return {
    activateForSession,
    deactivateSession,
    cancelInFlight,
    markTurnStarted,
    markTurnEnded,
    getActive,
    evictPlugin,
    executePrivateTool,
    loadExpertSkillBody,
    runBeforeTurnFinish,
    disposeAll,
  };
}

export type ExpertInstanceManager = ReturnType<typeof createExpertInstanceManager>;
