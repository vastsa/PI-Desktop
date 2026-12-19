/**
 * Session launch integration for Session Experts (D2, D6, D7, D8, D9).
 *
 * Called ONLY when a session actually launches a turn (never on history browse):
 * 1. Rejects Experts on remote workspaces (`EXPERT_UNSUPPORTED_SURFACE`).
 * 2. Resolves the session's bound Expert against enabled plugins; if unavailable,
 *    blocks sending with `EXPERT_UNAVAILABLE` (history stays read-only).
 * 3. If resolved via smooth upgrade (`status === "upgraded"`), lazily persists
 *    the new `boundVersion` via `experts.updateBoundVersion`.
 * 4. Verifies `baseMode` (`agent` | `ptc`) is allowed by the Expert.
 * 5. Activates the Expert instance on-demand and builds the sidecar payload:
 *    - Expert system prompt section
 *    - Role-scoped private tools (with instance-generation `ptcBinding` in PTC)
 *    - Role-scoped private skills (outside QuickJS sandbox)
 *    - Expert local subagents (plus `inheritGlobal` policy)
 *    - Pre-completion check specs (`beforeTurnFinish`)
 */
import {
  ErrorCodes,
  expertAllowsBaseMode,
  normalizeBaseMode,
  type BaseMode,
  type SessionExpertBinding,
} from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { AssembledExpertResources, ExpertRegistry } from "./expert-registry";
import type { ExpertInstanceManager } from "./expert-instance-manager";

export type ExpertSidecarPayload = {
  pluginId: string;
  expertId: string;
  label: string;
  version: string;
  generation: string;
  systemPrompt?: string;
  checks: AssembledExpertResources["checks"];
  /** Private tools granted to `"main"` role. */
  mainPrivateTools: Array<{
    name: string;
    fullName: string;
    description: string;
    risk: "low" | "medium" | "high";
    planSafeActions?: string[];
    schema: Record<string, unknown>;
    ptcBinding?: string;
    expertPrivate: true;
  }>;
  /** Private skills granted to `"main"` role (stays outside QuickJS sandbox in PTC). */
  mainSkills: Array<{ id: string; name: string; description: string }>;
  /** All private skills & tools indexed by subagent role name for delegated execution. */
  roleGrants: Record<
    string,
    {
      tools: Array<{
        name: string;
        fullName: string;
        description: string;
        risk: "low" | "medium" | "high";
        planSafeActions?: string[];
        schema: Record<string, unknown>;
        ptcBinding?: string;
        expertPrivate: true;
      }>;
      skills: Array<{ id: string; name: string; description: string }>;
      mcp: string[];
    }
  >;
  inheritGlobalSubagents: boolean;
  localSubagents: Array<{
    name: string;
    description: string;
    prompt: string;
    tools?: string[];
    model?: string;
    thinkingLevel?: string;
    expertRole: true;
  }>;
};

export async function prepareExpertForTurnLaunch(input: {
  sessionId: string;
  binding: SessionExpertBinding;
  baseMode: BaseMode;
  workspacePath?: string;
  remoteWorkspace?: boolean;
  host: HostProcess;
  registry: ExpertRegistry;
  instances: ExpertInstanceManager;
}): Promise<ExpertSidecarPayload> {
  if (input.remoteWorkspace) {
    throw Object.assign(
      new Error("Session Experts are not supported on remote workspaces in v1"),
      { errorCode: ErrorCodes.EXPERT_UNSUPPORTED_SURFACE },
    );
  }

  const resolved = await input.registry.resolveSessionExpert(input.binding);
  if (!resolved.ok) {
    const reason = resolved.status.reason;
    const message =
      reason === "plugin_disabled"
        ? `Expert "${input.binding.expertId}" is unavailable because plugin "${input.binding.pluginId}" is disabled. Re-enable the plugin to continue this session.`
        : reason === "expert_removed"
          ? `Expert "${input.binding.expertId}" was removed from plugin "${input.binding.pluginId}".`
          : `Expert "${input.binding.expertId}" is unavailable because plugin "${input.binding.pluginId}" is uninstalled. Reinstall the plugin to continue this session.`;
    throw Object.assign(new Error(message), {
      errorCode: ErrorCodes.EXPERT_UNAVAILABLE,
      data: { errorCode: ErrorCodes.EXPERT_UNAVAILABLE, resolution: resolved.status },
    });
  }

  const effectiveBaseMode = normalizeBaseMode(input.baseMode);
  if (!expertAllowsBaseMode(resolved.resolved.resolution.baseModes, effectiveBaseMode)) {
    throw Object.assign(
      new Error(`Expert "${resolved.resolved.resolution.label}" does not allow base mode "${effectiveBaseMode}"`),
      { errorCode: ErrorCodes.EXPERT_BASE_MODE_NOT_ALLOWED },
    );
  }

  // Lazy DB update ONLY on actual turn launch when a smooth upgrade resolved to `latest`.
  if (resolved.resolved.resolution.status === "upgraded") {
    await input.host.call("experts.updateBoundVersion", {
      sessionId: input.sessionId,
      pluginId: input.binding.pluginId,
      expertId: input.binding.expertId,
      version: resolved.resolved.resolution.version,
    });
  }

  const includePtc = effectiveBaseMode === "ptc";
  const instance = await input.instances.activateForSession(
    input.sessionId,
    resolved.resolved,
    (generation) =>
      input.registry.assembleExpertResources(resolved.resolved, generation, includePtc),
    input.workspacePath,
    includePtc,
  );

  const res = instance.resources;
  const toolByName = new Map(res.privateTools.map((t) => [t.name, t]));
  const skillByRel = new Map(res.skills.map((s) => [s.relativePath, s]));

  const mapTools = (names: string[]) =>
    names
      .map((name) => toolByName.get(name))
      .filter((t): t is NonNullable<typeof t> => Boolean(t))
      .map((t) => ({ ...t, expertPrivate: true as const }));

  const mapSkills = (rels: string[]) =>
    rels
      .map((rel) => skillByRel.get(rel))
      .filter((s): s is NonNullable<typeof s> => Boolean(s))
      .map((s) => ({ id: s.id, name: s.name, description: s.description }));

  const mainScope = res.roles.main ?? { tools: [], mcp: [], skills: [] };
  const roleGrants: ExpertSidecarPayload["roleGrants"] = {};
  for (const [roleName, scope] of Object.entries(res.roles)) {
    roleGrants[roleName] = {
      tools: mapTools(scope.tools),
      skills: mapSkills(scope.skills),
      mcp: [...scope.mcp],
    };
  }

  return {
    pluginId: res.pluginId,
    expertId: res.expertId,
    label: res.label,
    version: res.version,
    generation: instance.generation,
    ...(res.systemPrompt ? { systemPrompt: res.systemPrompt } : {}),
    checks: res.checks,
    mainPrivateTools: mapTools(mainScope.tools),
    mainSkills: mapSkills(mainScope.skills),
    roleGrants,
    inheritGlobalSubagents: res.inheritGlobalSubagents,
    localSubagents: res.localSubagents.map((sub) => ({
      name: sub.name,
      description: sub.description,
      prompt: sub.prompt,
      tools: sub.builtinTools ? [...sub.builtinTools] : [],
      ...(sub.model ? { model: sub.model } : {}),
      ...(sub.thinkingLevel ? { thinkingLevel: sub.thinkingLevel } : {}),
      expertRole: true as const,
    })),
  };
}

/** Validate `session.configure` Agent ↔ PTC switches against running turns and bound Expert `baseModes`. */
export async function validateSessionBaseModeSwitch(input: {
  host: HostProcess;
  registry?: ExpertRegistry;
  sessionId: string;
  nextMode: string;
  isTurnRunning: boolean;
}): Promise<void> {
  if (input.nextMode !== "agent" && input.nextMode !== "ptc") return;
  const cur = await input.host.call<{
    session?: {
      mode?: string;
      baseMode?: string;
      projectPath?: string | null;
      expert?: SessionExpertBinding | null;
    } | null;
  }>("session.get", { id: input.sessionId, messageLimit: 1 });
  const session = cur?.session;
  if (!session) return;
  const curBase = session.baseMode ?? session.mode ?? "agent";
  if (input.isTurnRunning && curBase !== input.nextMode) {
    throw Object.assign(new Error("Cannot switch Agent/PTC while a turn is running"), {
      errorCode: ErrorCodes.AGENT_BUSY,
    });
  }
  if (session.expert && input.registry) {
    const resolved = await input.registry.resolveSessionExpert(session.expert);
    if (
      resolved.ok &&
      !expertAllowsBaseMode(resolved.resolved.resolution.baseModes, input.nextMode)
    ) {
      throw Object.assign(
        new Error(
          `Expert "${resolved.resolved.resolution.label}" does not allow base mode "${input.nextMode}"`,
        ),
        { errorCode: ErrorCodes.EXPERT_BASE_MODE_NOT_ALLOWED },
      );
    }
  }
}
