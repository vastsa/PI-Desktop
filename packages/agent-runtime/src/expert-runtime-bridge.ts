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
  type RuntimeExpertToolSpec,
} from "./expert-finish-gate.js";

export function buildExpertPrivateAgentTool(
  spec: RuntimeExpertToolSpec,
  sessionId: string,
  host: ExpertHostCaller,
  role: string,
): AgentTool {
  return {
    name: spec.fullName,
    label: spec.name,
    description: spec.description || `${spec.name} (Expert private tool)`,
    parameters: (spec.schema ?? Type.Object({})) as AgentTool["parameters"],
    executionMode: "sequential" as const,
    execute: async (_toolCallId, params) => {
      const res = await host.call<{
        ok?: boolean;
        content?: unknown;
        isError?: boolean;
        errorCode?: string;
      }>("experts.privateTool.execute", {
        sessionId,
        toolName: spec.fullName,
        args: (params ?? {}) as Record<string, unknown>,
        role,
        ...(spec.ptcBinding ? { ptcBinding: spec.ptcBinding } : {}),
      });
      const text =
        typeof res?.content === "string"
          ? res.content
          : JSON.stringify(res?.content ?? null, null, 2);
      return {
        content: [{ type: "text", text }],
        details: {
          ...(res?.errorCode ? { errorCode: res.errorCode } : {}),
          expertPrivate: true,
        },
        isError: res?.isError === true || res?.ok === false,
      };
    },
  };
}

/** Build role-scoped Expert private tools for a delegated local subagent (D7). */
export function buildExpertRolePrivateTools(
  expert: RuntimeExpertConfig | undefined,
  roleName: string,
  sessionId: string,
  host: ExpertHostCaller,
): AgentTool[] {
  if (!expert) return [];
  const grant = expert.roleGrants[roleName];
  if (!grant || grant.tools.length === 0) return [];
  return grant.tools.map((tool) => buildExpertPrivateAgentTool(tool, sessionId, host, roleName));
}

/** Exclude `main`'s Expert private tools before resolving a delegated subagent's inherited tool list. */
export function filterNonExpertToolNames(
  toolNames: readonly string[],
  expert: RuntimeExpertConfig | undefined,
): string[] {
  if (!expert) return [...toolNames];
  const mainPrivate = new Set(expert.mainPrivateTools.map((t) => t.fullName));
  return toolNames.filter((name) => !name.startsWith("expert__") && !mainPrivate.has(name));
}

/** Assemble role-scoped Expert private tools and Skill access for a delegated subagent (D7). */
export function assembleExpertSubagentTools(opts: {
  expert: RuntimeExpertConfig | undefined;
  roleName: string;
  sessionId: string;
  host: ExpertHostCaller;
  baseTools: AgentTool[];
  skillTool?: AgentTool;
}): {
  delegateTools: AgentTool[];
  rolePrivateTools: AgentTool[];
  declaredToolNames: string[];
  hasRoleSkills: boolean;
} {
  const rolePrivateTools = buildExpertRolePrivateTools(opts.expert, opts.roleName, opts.sessionId, opts.host);
  const hasRoleSkills = Boolean(opts.expert?.roleGrants[opts.roleName]?.skills.length);
  const extraSkill =
    hasRoleSkills && opts.skillTool && !opts.baseTools.some((t) => t.name === opts.skillTool!.name)
      ? [opts.skillTool]
      : [];
  const delegateTools = [...opts.baseTools, ...extraSkill];
  const declaredToolNames = [
    ...delegateTools.map((t) => t.name),
    ...rolePrivateTools.map((t) => t.name),
  ];
  return { delegateTools, rolePrivateTools, declaredToolNames, hasRoleSkills };
}

/** Role-scoped Expert skill prompt note for a delegated subagent. */
export function expertRoleSkillGuidance(
  expert: RuntimeExpertConfig | undefined,
  roleName: string,
): string | undefined {
  if (!expert) return undefined;
  const grant = expert.roleGrants[roleName];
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
