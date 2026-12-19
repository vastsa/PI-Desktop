/**
 * Thin runtime helpers connecting `DesktopAgentRuntime` to `ExpertFinishGate`,
 * Expert private tool execution, role-scoped subagent private tools/skills, and
 * `SubmitPlan` / `CompleteStage` / ordinary-delivery pre-completion checks.
 */
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import {
  ExpertFinishGate,
  formatExpertRevisionMessage,
  type ExpertHostCaller,
  type RuntimeExpertConfig,
  type RuntimeExpertMcpToolSpec,
  type RuntimeExpertRoleGrant,
  type RuntimeExpertToolSpec,
} from "./expert-finish-gate.js";

export type ExpertPluginToolDef = {
  name: string;
  description?: string;
  parameters?: unknown;
  risk?: "low" | "medium" | "high";
  planSafeActions?: readonly string[];
  ptcBinding?: string;
  mcpServerId?: string;
  expertPrivate?: true;
  expertPrivateMcp?: true;
};

export type ExpertToolExecFactory = (def: ExpertPluginToolDef) => AgentTool;

export type ExpertToolBuildOptions = {
  turnId?: string;
  mode?: string;
  contractMode?: boolean;
  execTool?: ExpertToolExecFactory;
};

/** Safe own-property lookup on `expert.roleGrants` (never inherits prototype keys). */
export function getExpertRoleGrant(
  expert: RuntimeExpertConfig | undefined,
  roleName: string,
): RuntimeExpertRoleGrant | undefined {
  if (!expert || !expert.roleGrants || !Object.hasOwn(expert.roleGrants, roleName)) {
    return undefined;
  }
  return expert.roleGrants[roleName];
}

/** True iff a plugin or Expert private tool declares non-empty `planSafeActions` (never true for MCP / Expert MCP). */
export function isPlanSafeToolDef(
  def: Pick<ExpertPluginToolDef, "name" | "planSafeActions" | "expertPrivateMcp">,
): boolean {
  if (def.expertPrivateMcp || def.name.startsWith("expert_mcp_") || def.name.startsWith("mcp_")) {
    return false;
  }
  return Array.isArray(def.planSafeActions) && def.planSafeActions.length > 0;
}

export function expertPrivateToolToPluginDef(spec: RuntimeExpertToolSpec): ExpertPluginToolDef {
  return {
    name: spec.fullName,
    description: spec.description || `${spec.name} (Expert private tool)`,
    parameters: spec.schema,
    risk: spec.risk,
    ...(spec.planSafeActions?.length ? { planSafeActions: [...spec.planSafeActions] } : {}),
    ...(spec.ptcBinding ? { ptcBinding: spec.ptcBinding } : {}),
    expertPrivate: true as const,
  };
}

export function expertPrivateMcpToolToPluginDef(spec: RuntimeExpertMcpToolSpec): ExpertPluginToolDef {
  return {
    name: spec.fullName,
    description: spec.description || `${spec.toolName} (Expert private MCP tool)`,
    parameters: spec.schema,
    mcpServerId: spec.serverId,
    ...(spec.ptcBinding ? { ptcBinding: spec.ptcBinding } : {}),
    expertPrivateMcp: true as const,
  };
}

/** Merge `main` Expert private tools & private MCP tools into the plugin tool list without duplicating names. */
export function mergeMainExpertPluginTools<T extends ExpertPluginToolDef>(
  pluginTools: readonly T[],
  expert: RuntimeExpertConfig | undefined,
): T[] {
  if (!expert) return [...pluginTools];
  const seen = new Set(pluginTools.map((t) => t.name));
  const merged: T[] = [...pluginTools];
  for (const spec of expert.mainPrivateTools ?? []) {
    if (!seen.has(spec.fullName)) {
      seen.add(spec.fullName);
      merged.push(expertPrivateToolToPluginDef(spec) as T);
    }
  }
  for (const spec of expert.mainPrivateMcpTools ?? []) {
    if (!seen.has(spec.fullName)) {
      seen.add(spec.fullName);
      merged.push(expertPrivateMcpToolToPluginDef(spec) as T);
    }
  }
  return merged;
}

export function createRuntimeExpertFinishGate(opts: {
  sessionId: string;
  host: ExpertHostCaller;
  expert: RuntimeExpertConfig | undefined;
  getElapsedMs: () => number;
  isAborted: () => boolean;
  hasPendingSteering: () => boolean;
  setActivity: (
    activity:
      | { phase: "expert-checking"; since: number; expertLabel: string; revisionCount?: number }
      | { phase: "expert-revising"; since: number; expertLabel: string; revisionCount: number; reason?: string },
  ) => void;
  clearExpertActivity: () => void;
}): ExpertFinishGate | undefined {
  if (!opts.expert) return undefined;
  const label = opts.expert.label;
  return new ExpertFinishGate(opts.sessionId, opts.host, opts.expert, {
    onPhase: (phase, detail) => {
      if (phase === "expert-checking") {
        opts.setActivity({ phase, since: Date.now(), expertLabel: label, revisionCount: detail?.revisionCount });
      } else if (phase === "expert-revising") {
        opts.setActivity({
          phase,
          since: Date.now(),
          expertLabel: label,
          revisionCount: detail?.revisionCount ?? 1,
          ...(detail?.reason ? { reason: detail.reason } : {}),
        });
      } else if (phase === "idle") {
        opts.clearExpertActivity();
      }
    },
    getUsage: () => ({ inputTokens: 0, outputTokens: 0, elapsedMs: opts.getElapsedMs() }),
    isAborted: opts.isAborted,
    hasPendingSteering: opts.hasPendingSteering,
  });
}

/** Append an active Expert revision reminder to a post-compaction continuation summary (P0-8). */
export function appendExpertCompactionReminder(
  summary: string,
  gate: ExpertFinishGate | undefined,
): string {
  const reminder = gate?.compactionReminderNotice();
  if (!reminder || summary.includes(reminder)) return summary;
  return [summary, reminder].filter(Boolean).join("\n\n");
}

function formatHostToolContent(rawContent: unknown): string {
  if (typeof rawContent === "string") return rawContent;
  if (rawContent && typeof rawContent === "object" && !Array.isArray(rawContent)) {
    const rec = rawContent as Record<string, unknown>;
    if (Array.isArray(rec.content)) {
      const texts = rec.content
        .map((block) =>
          block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block
            ? String((block as { text?: unknown }).text ?? "")
            : "",
        )
        .filter(Boolean);
      if (texts.length > 0) return texts.join("\n");
    }
  }
  return JSON.stringify(rawContent ?? null, null, 2);
}

function buildExpertToolViaToolsExecute(
  def: ExpertPluginToolDef,
  label: string,
  sessionId: string,
  host: ExpertHostCaller,
  role: string,
  opts?: { turnId?: string; mode?: string },
): AgentTool {
  const isMcp = def.expertPrivateMcp === true || def.name.startsWith("expert_mcp_");
  return {
    name: def.name,
    label,
    description: def.description || `${label} (Expert private tool)`,
    parameters: (def.parameters ?? Type.Object({})) as AgentTool["parameters"],
    executionMode: "sequential" as const,
    execute: async (toolCallId, params, signal) => {
      if (signal?.aborted) {
        throw Object.assign(new Error("tool execution aborted before it started"), {
          errorCode: "TOOL_ABORTED",
        });
      }
      const ABORTED = Symbol("expert-tool-aborted");
      let settled = false;
      let resolveAborted: ((marker: typeof ABORTED) => void) | undefined;
      const aborted = new Promise<typeof ABORTED>((resolve) => {
        resolveAborted = resolve;
      });
      const onAbort = () => {
        if (settled) return;
        void host
          .call("tools.abort", {
            sessionId,
            toolCallId,
            toolName: def.name,
          })
          .catch(() => undefined)
          .finally(() => resolveAborted?.(ABORTED));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        const execution = host.call<{
          ok?: boolean;
          content?: unknown;
          isError?: boolean;
          errorCode?: string;
          denied?: boolean;
        }>("tools.execute", {
          sessionId,
          ...(opts?.turnId ? { turnId: opts.turnId } : {}),
          toolCallId,
          toolName: def.name,
          args: (params ?? {}) as Record<string, unknown>,
          mode: opts?.mode ?? "agent",
          ...(!isMcp
            ? {
                ...(def.risk ? { declaredRisk: def.risk } : {}),
                ...(Array.isArray(def.planSafeActions) && def.planSafeActions.length > 0
                  ? { planSafeActions: [...def.planSafeActions] }
                  : {}),
              }
            : {}),
          ...(def.ptcBinding ? { ptcBinding: def.ptcBinding } : {}),
          expertRole: role,
        });
        execution.catch(() => undefined);
        const raced = await Promise.race([execution, aborted]);
        if (raced === ABORTED) {
          throw Object.assign(new Error(`tool execution aborted while ${def.name} was running`), {
            errorCode: "TOOL_ABORTED",
          });
        }
        const res = raced;
        const text = formatHostToolContent(res?.content);
        return {
          content: [{ type: "text", text }],
          details: {
            ...(res?.errorCode ? { errorCode: res.errorCode } : {}),
            ...(res?.denied ? { denied: true } : {}),
            ...(isMcp ? { expertPrivateMcp: true } : { expertPrivate: true }),
          },
          isError: res?.isError === true || res?.ok === false,
        };
      } finally {
        settled = true;
        signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}

export function buildExpertPrivateAgentTool(
  spec: RuntimeExpertToolSpec,
  sessionId: string,
  host: ExpertHostCaller,
  role: string,
  opts?: ExpertToolBuildOptions,
): AgentTool {
  const def = expertPrivateToolToPluginDef(spec);
  if (opts?.execTool) return opts.execTool(def);
  return buildExpertToolViaToolsExecute(def, spec.name, sessionId, host, role, opts);
}

export function buildExpertPrivateMcpAgentTool(
  spec: RuntimeExpertMcpToolSpec,
  sessionId: string,
  host: ExpertHostCaller,
  role: string,
  opts?: ExpertToolBuildOptions,
): AgentTool {
  const def = expertPrivateMcpToolToPluginDef(spec);
  if (opts?.execTool) return opts.execTool(def);
  return buildExpertToolViaToolsExecute(def, spec.toolName, sessionId, host, role, opts);
}

/** Build role-scoped Expert private tools (`expert_*`) for a delegated local subagent (D7). */
export function buildExpertRolePrivateTools(
  expert: RuntimeExpertConfig | undefined,
  roleName: string,
  sessionId: string,
  host: ExpertHostCaller,
  opts?: ExpertToolBuildOptions,
): AgentTool[] {
  const grant = getExpertRoleGrant(expert, roleName);
  if (!grant || grant.tools.length === 0) return [];
  const visible = opts?.contractMode
    ? grant.tools.filter((tool) => isPlanSafeToolDef(expertPrivateToolToPluginDef(tool)))
    : grant.tools;
  return visible.map((tool) => buildExpertPrivateAgentTool(tool, sessionId, host, roleName, opts));
}

/** Build role-scoped Expert private MCP tools (`expert_mcp_*`) for a delegated local subagent (D7). */
export function buildExpertRolePrivateMcpTools(
  expert: RuntimeExpertConfig | undefined,
  roleName: string,
  sessionId: string,
  host: ExpertHostCaller,
  opts?: ExpertToolBuildOptions,
): AgentTool[] {
  if (opts?.contractMode) return [];
  const grant = getExpertRoleGrant(expert, roleName);
  const mcpTools = grant?.mcpTools ?? [];
  if (mcpTools.length === 0) return [];
  return mcpTools.map((tool) => buildExpertPrivateMcpAgentTool(tool, sessionId, host, roleName, opts));
}

/** Exclude all Expert private & private MCP tools before resolving a delegated subagent's inherited tool list. */
export function filterNonExpertToolNames(
  toolNames: readonly string[],
  expert: RuntimeExpertConfig | undefined,
): string[] {
  if (!expert) return [...toolNames];
  const mainPrivate = new Set([
    ...(expert.mainPrivateTools ?? []).map((t) => t.fullName),
    ...(expert.mainPrivateMcpTools ?? []).map((t) => t.fullName),
  ]);
  return toolNames.filter((name) => !name.startsWith("expert_") && !mainPrivate.has(name));
}

/** Assemble role-scoped Expert private tools, private MCP tools, and Skill access for a delegated subagent (D7). */
export function assembleExpertSubagentTools(opts: {
  expert: RuntimeExpertConfig | undefined;
  roleName: string;
  sessionId: string;
  host: ExpertHostCaller;
  baseTools: AgentTool[];
  skillTool?: AgentTool;
  turnId?: string;
  mode?: string;
  contractMode?: boolean;
  execTool?: ExpertToolExecFactory;
}): {
  delegateTools: AgentTool[];
  rolePrivateTools: AgentTool[];
  rolePrivateMcpTools: AgentTool[];
  declaredToolNames: string[];
  hasRoleSkills: boolean;
} {
  const buildOpts: ExpertToolBuildOptions = {
    turnId: opts.turnId,
    mode: opts.mode,
    contractMode: opts.contractMode,
    execTool: opts.execTool,
  };
  const rolePrivateTools = buildExpertRolePrivateTools(
    opts.expert,
    opts.roleName,
    opts.sessionId,
    opts.host,
    buildOpts,
  );
  const rolePrivateMcpTools = buildExpertRolePrivateMcpTools(
    opts.expert,
    opts.roleName,
    opts.sessionId,
    opts.host,
    buildOpts,
  );
  const grant = getExpertRoleGrant(opts.expert, opts.roleName);
  const hasRoleSkills = !opts.contractMode && Boolean(grant?.skills.length);
  const extraSkill =
    hasRoleSkills && opts.skillTool && !opts.baseTools.some((t) => t.name === opts.skillTool!.name)
      ? [opts.skillTool]
      : [];
  const delegateTools = [
    ...opts.baseTools,
    ...extraSkill,
    ...rolePrivateTools,
    ...rolePrivateMcpTools,
  ];
  const declaredToolNames = delegateTools.map((t) => t.name);
  return { delegateTools, rolePrivateTools, rolePrivateMcpTools, declaredToolNames, hasRoleSkills };
}

/** Role-scoped Expert skill prompt note for a delegated subagent. */
export function expertRoleSkillGuidance(
  expert: RuntimeExpertConfig | undefined,
  roleName: string,
): string | undefined {
  const grant = getExpertRoleGrant(expert, roleName);
  if (!grant || grant.skills.length === 0) return undefined;
  const lines = grant.skills.map((s) => `- \`${s.id}\`: ${s.name} — ${s.description}`);
  return `Expert private skills available to this role (load via Skill tool):\n${lines.join("\n")}`;
}

/** Extract latest assistant response text from pi-agent-core messages for `delivery` check. */
export function extractLatestAssistantText(messages: readonly AgentMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;
    if (typeof msg.content === "string") return msg.content;
    if (Array.isArray(msg.content)) {
      return msg.content
        .map((block) =>
          block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block
            ? String((block as { text?: unknown }).text ?? "")
            : "",
        )
        .filter(Boolean)
        .join("\n");
    }
  }
  return "";
}

/**
 * Evaluate `beforeTurnFinish` for `planDraft` (inside SubmitPlan) or `goalStage`
 * (inside CompleteStage). Returns a tool error result when Expert requests a
 * revision or blocks commit, or `undefined` when commit may proceed.
 */
export async function evaluateExpertToolCommitGate(
  gate: ExpertFinishGate | undefined,
  expert: RuntimeExpertConfig | undefined,
  turnId: string | undefined,
  surface: "planDraft" | "goalStage",
  candidate: {
    planTitle?: string;
    planMarkdown?: string;
    stageSummary?: string;
    stageArtifacts?: Record<string, string>;
  },
): Promise<{
  content: Array<{ type: "text"; text: string }>;
  details: Record<string, unknown>;
  isError: true;
  terminate?: true;
} | undefined> {
  if (!gate || !expert || !turnId || !gate.hasChecksFor(surface)) return undefined;
  const result = await gate.evaluate(turnId, surface, candidate);
  if (result.outcome === "accept") return undefined;
  if (result.outcome === "aborted") {
    return {
      content: [{ type: "text", text: "Expert check was cancelled." }],
      details: { errorCode: "TURN_ABORTED" },
      isError: true,
      terminate: true,
    };
  }
  if (result.outcome === "revise") {
    return {
      content: [
        {
          type: "text",
          text: formatExpertRevisionMessage(
            expert.label,
            expert.version,
            result.checkId,
            result.message,
            result.reason,
          ),
        },
      ],
      details: { errorCode: "EXPERT_REVISION_REQUIRED", checkId: result.checkId, revisionCount: result.revisionCount },
      isError: true,
    };
  }
  return {
    content: [
      {
        type: "text",
        text: `Expert "${expert.label}" blocked submission (${result.checkId}): ${result.reason}${result.details ? `\n${result.details}` : ""}`,
      },
    ],
    details: { errorCode: "EXPERT_CHECK_BLOCKED", checkId: result.checkId },
    isError: true,
    terminate: true,
  };
}

export type ExpertDeliveryLoopOps = {
  turnId: string;
  gate: ExpertFinishGate;
  expert: RuntimeExpertConfig;
  isStopped: () => boolean;
  hasPendingSteering: () => boolean;
  latestAssistantText: () => string;
  drainSteeringAndRecover: () => Promise<boolean>;
  continueWithRevision: (revisionCount: number, feedback: AgentMessage) => Promise<boolean>;
  onBlocked: (error: { code: string; message: string; retriable: false }) => void;
};

/**
 * Same-turn `beforeTurnFinish("delivery")` loop before final `agent_end` commit (D6).
 * Returns `true` if final `turn_end` + `agent_end` should be emitted, or `false` if blocked/stopped.
 */
export async function runExpertDeliveryLoop(ops: ExpertDeliveryLoopOps): Promise<boolean> {
  while (!ops.isStopped()) {
    if (ops.hasPendingSteering()) {
      if (!(await ops.drainSteeringAndRecover())) return false;
      continue;
    }
    const verdict = await ops.gate.evaluate(ops.turnId, "delivery", {
      assistantText: ops.latestAssistantText(),
    });
    if (verdict.outcome === "accept") {
      return !ops.isStopped();
    }
    if (verdict.outcome === "aborted") {
      if (!ops.isStopped() && ops.hasPendingSteering()) continue;
      return false;
    }
    if (verdict.outcome === "blocked") {
      ops.onBlocked({
        code: "EXPERT_CHECK_BLOCKED",
        message: `Expert "${ops.expert.label}" blocked completion (${verdict.checkId}): ${verdict.reason}`,
        retriable: false,
      });
      return false;
    }
    const feedback: AgentMessage = {
      role: "user",
      content: formatExpertRevisionMessage(
        ops.expert.label,
        ops.expert.version,
        verdict.checkId,
        verdict.message,
        verdict.reason,
      ),
      timestamp: Date.now(),
    };
    if (!(await ops.continueWithRevision(verdict.revisionCount, feedback))) return false;
  }
  return false;
}
