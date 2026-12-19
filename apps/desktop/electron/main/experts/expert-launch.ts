/**
 * Session launch integration for Session Experts (D2, D6, D7, D8, D9).
 *
 * Called ONLY when a session actually launches a turn (never on history browse):
 * 1. Rejects Experts on remote workspaces (`EXPERT_UNSUPPORTED_SURFACE`).
 * 2. Resolves the session's bound Expert against enabled plugins (skipping avatar I/O);
 *    if unavailable, blocks sending with `EXPERT_UNAVAILABLE` (history stays read-only).
 * 3. If resolved via smooth upgrade (`status === "upgraded"`), lazily persists
 *    the new `boundVersion` via `experts.updateBoundVersion` and emits `expertsChanged`.
 * 4. Verifies `baseMode` (`agent` | `ptc`) is allowed by the Expert.
 * 5. Activates (or warm-reuses across Agent <-> PTC) the Expert instance on-demand
 *    and builds the sidecar payload:
 *    - Expert system prompt section
 *    - Role-scoped private tools & private MCP tools (`ptcBinding` included only in PTC)
 *    - Role-scoped private skills (outside QuickJS sandbox)
 *    - Expert local subagents (plus `inheritGlobal` policy)
 *    - Pre-completion check specs (`beforeTurnFinish`)
 */
import {
  ErrorCodes,
  expertAllowsBaseMode,
  normalizeBaseMode,
  type BaseMode,
  type ExpertPrivateMcpToolDescriptor,
  type ExpertSidecarPayload,
  type SessionExpertBinding,
} from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import type { ExpertInstanceManager } from "./expert-instance-manager";
import type { ExpertMcpManager } from "./expert-mcp-manager";
import type { ExpertRegistry } from "./expert-registry";

export type { ExpertSidecarPayload };

function stripPtcIfNeeded<T extends { ptcBinding?: string }>(item: T, includePtc: boolean): T {
  if (includePtc) return { ...item };
  const { ptcBinding: _omitted, ...rest } = item;
  return rest as T;
}

export async function prepareExpertForTurnLaunch(input: {
  sessionId: string;
  binding: SessionExpertBinding;
  baseMode: BaseMode;
  projectPath?: string | null;
  workspacePath?: string;
  remoteWorkspace?: boolean;
  host: HostProcess;
  registry: ExpertRegistry;
  instances: ExpertInstanceManager;
  mcp?: ExpertMcpManager;
  onExpertsChanged?: (payload: {
    reason: string;
    sessionId: string;
    pluginId: string;
    expertId: string;
    version: string;
  }) => void;
}): Promise<ExpertSidecarPayload> {
  if (input.remoteWorkspace) {
    throw Object.assign(
      new Error("Session Experts are not supported on remote workspaces in v1"),
      { errorCode: ErrorCodes.EXPERT_UNSUPPORTED_SURFACE },
    );
  }

  const scopeProjectPath = input.projectPath !== undefined ? input.projectPath : (input.workspacePath ?? null);
  const resolved = await input.registry.resolveSessionExpert(input.binding, scopeProjectPath, {
    skipAvatar: true,
  });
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
    input.onExpertsChanged?.({
      reason: "bound_version_upgraded",
      sessionId: input.sessionId,
      pluginId: input.binding.pluginId,
      expertId: input.binding.expertId,
      version: resolved.resolved.resolution.version,
    });
  }

  const includePtc = effectiveBaseMode === "ptc";
  // Always assemble with `ptcBinding` so Agent <-> PTC stays a warm switch (M4).
  const instance = await input.instances.activateForSession(
    input.sessionId,
    resolved.resolved,
    (generation) => input.registry.assembleExpertResources(resolved.resolved, generation, true),
    input.workspacePath,
  );

  const res = instance.resources;
  const toolByName = new Map(res.privateTools.map((t) => [t.name, t]));
  const skillByRel = new Map(res.skills.map((s) => [s.relativePath, s]));
  const mcpSnapshot = input.mcp?.getSessionTools(input.sessionId);

  const mapTools = (names: string[]) =>
    names
      .map((name) => toolByName.get(name))
      .filter((t): t is NonNullable<typeof t> => Boolean(t))
      .map((t) => stripPtcIfNeeded({ ...t, expertPrivate: true as const }, includePtc));

  const mapMcpTools = (roleName: string): ExpertPrivateMcpToolDescriptor[] => {
    if (!mcpSnapshot || !Object.hasOwn(mcpSnapshot.toolsByRole, roleName)) return [];
    return mcpSnapshot.toolsByRole[roleName].map((t) => stripPtcIfNeeded(t, includePtc));
  };

  const mapSkills = (rels: string[]) =>
    rels
      .map((rel) => skillByRel.get(rel))
      .filter((s): s is NonNullable<typeof s> => Boolean(s))
      .map((s) => ({ id: s.id, name: s.name, description: s.description }));

  const mainScope = Object.hasOwn(res.roles, "main")
    ? res.roles.main
    : { tools: [], mcp: [], skills: [] };
  const mainPrivateMcpTools = mapMcpTools("main");
  const roleGrants: ExpertSidecarPayload["roleGrants"] = {};
  for (const [roleName, scope] of Object.entries(res.roles)) {
    const roleMcpTools = mapMcpTools(roleName);
    roleGrants[roleName] = {
      tools: mapTools(scope.tools),
      skills: mapSkills(scope.skills),
      mcp: [...scope.mcp],
      ...(roleMcpTools.length > 0 ? { mcpTools: roleMcpTools } : {}),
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
    ...(mainPrivateMcpTools.length > 0 ? { mainPrivateMcpTools } : {}),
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

/** Validate `session.create` Expert binding against enabled plugins, latest version, and base mode. */
export function validateSessionCreateExpert(input: {
  expert: unknown;
  projectPath?: string | null;
  mode: string;
  registry?: ExpertRegistry;
}): void {
  if (input.expert === undefined || input.expert === null) return;
  if (typeof input.expert !== "object" || Array.isArray(input.expert)) {
    throw Object.assign(new Error("Invalid Expert binding"), {
      errorCode: ErrorCodes.INVALID_ARGUMENT,
    });
  }
  const binding = input.expert as Partial<SessionExpertBinding>;
  const pluginId = typeof binding.pluginId === "string" ? binding.pluginId.trim() : "";
  const expertId = typeof binding.expertId === "string" ? binding.expertId.trim() : "";
  const boundVersion = typeof binding.boundVersion === "string" ? binding.boundVersion.trim() : "";
  if (!pluginId || !expertId || !boundVersion) {
    throw Object.assign(new Error("Expert binding requires pluginId, expertId, and boundVersion"), {
      errorCode: ErrorCodes.INVALID_ARGUMENT,
    });
  }
  if (typeof input.projectPath === "string" && input.projectPath.trimStart().startsWith("remote-project:")) {
    throw Object.assign(
      new Error("Session Experts are not supported on remote workspaces in v1"),
      { errorCode: ErrorCodes.EXPERT_UNSUPPORTED_SURFACE },
    );
  }
  if (!input.registry) {
    throw Object.assign(new Error("Session Expert registry is unavailable"), {
      errorCode: ErrorCodes.EXPERT_UNAVAILABLE,
    });
  }
  const entries = input.registry.listLatestExperts(input.projectPath ?? null);
  const entry = entries.find((e) => e.pluginId === pluginId && e.expertId === expertId);
  if (!entry) {
    throw Object.assign(
      new Error(`Expert "${expertId}" from plugin "${pluginId}" is unavailable in this workspace`),
      { errorCode: ErrorCodes.EXPERT_UNAVAILABLE },
    );
  }
  if (boundVersion !== entry.latestVersion) {
    throw Object.assign(
      new Error(
        `New sessions must bind to latest Expert version "${entry.latestVersion}" (got "${boundVersion}")`,
      ),
      { errorCode: ErrorCodes.INVALID_ARGUMENT },
    );
  }
  const baseMode = normalizeBaseMode(input.mode);
  if (!expertAllowsBaseMode(entry.baseModes, baseMode)) {
    throw Object.assign(
      new Error(`Expert "${entry.label}" does not allow base mode "${baseMode}"`),
      { errorCode: ErrorCodes.EXPERT_BASE_MODE_NOT_ALLOWED },
    );
  }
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
    const resolved = await input.registry.resolveSessionExpert(
      session.expert,
      session.projectPath ?? null,
      { skipAvatar: true },
    );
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
