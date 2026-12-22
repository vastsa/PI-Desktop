/**
 * Shared contracts for orthogonal Session Base Modes, multi-version Session
 * Experts, exclusive Host Task Slots (Plan / Goal), pre-completion checks
 * (`beforeTurnFinish`), and declarative business confirmations
 * (`requestConfirmation`).
 */

export const BASE_MODE_IDS = ["agent", "ptc"] as const;
export type BaseMode = (typeof BASE_MODE_IDS)[number];

export function isBaseMode(value: unknown): value is BaseMode {
  return value === "agent" || value === "ptc";
}

export function normalizeBaseMode(
  value: unknown,
  fallback: BaseMode = "agent",
): BaseMode {
  return isBaseMode(value) ? value : fallback;
}

/** Epoch boundary introduced by the Session Expert & Host Task refactor. */
export const CURRENT_SESSION_EPOCH = 2;

/** Fixed Goal defaults aligned with DeepSeek Harness (`dsh-goal`). */
export const GOAL_DEFAULT_MAX_ROUNDS = 256;
export const GOAL_BLOCKED_AFTER_CONSECUTIVE_ROUNDS = 3;

/**
 * Extreme in-turn revision soft guard threshold (aligned with Goal round cap).
 * Normal revision counts are decided solely by the Expert plugin; reaching a
 * multiple of this threshold pauses for an explicit user confirmation to guard
 * against buggy plugins looping endlessly in unattended runs.
 */
export const EXPERT_REVISION_LOOP_GUARD_THRESHOLD = 256;

export const EXPERT_ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
export const EXPERT_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const EXPERT_CHECK_SURFACES = [
  "delivery",
  "planDraft",
  "goalStage",
] as const;
export type ExpertCheckSurface = (typeof EXPERT_CHECK_SURFACES)[number];

export type SessionExpertBinding = {
  pluginId: string;
  expertId: string;
  boundVersion: string;
};

export type SessionPlanTaskPhase = "writing" | "awaiting_approval" | "executing";

export type SessionGoalTaskPhase =
  | "running"
  | "paused"
  | "blocked"
  | "completed"
  | "terminated";

export type SessionTaskSlot =
  | { kind: "none" }
  | {
      kind: "plan";
      planId?: string;
      filePath?: string;
      phase: SessionPlanTaskPhase;
    }
  | {
      kind: "goal";
      goalId?: string;
      phase: SessionGoalTaskPhase;
    };

export function isTaskSlotOccupied(slot: SessionTaskSlot | undefined | null): boolean {
  if (!slot || slot.kind === "none") return false;
  if (slot.kind === "plan") return true;
  return slot.phase !== "completed" && slot.phase !== "terminated";
}

export function isGoalPhaseTerminal(phase: SessionGoalTaskPhase): boolean {
  return phase === "completed" || phase === "terminated";
}

export type ExpertBaseModePolicy = {
  allowed: BaseMode[];
  preferred?: BaseMode;
};

export function normalizeExpertBaseModes(
  raw?: { allowed?: readonly BaseMode[]; preferred?: BaseMode },
): ExpertBaseModePolicy {
  const allowed = raw?.allowed?.length
    ? Array.from(new Set(raw.allowed.filter(isBaseMode)))
    : [...BASE_MODE_IDS];
  const finalAllowed: BaseMode[] = allowed.length > 0 ? allowed : [...BASE_MODE_IDS];
  const preferred =
    raw?.preferred && finalAllowed.includes(raw.preferred)
      ? raw.preferred
      : undefined;
  return preferred ? { allowed: finalAllowed, preferred } : { allowed: finalAllowed };
}

export function expertAllowsBaseMode(
  policy: ExpertBaseModePolicy | undefined | null,
  target: BaseMode,
): boolean {
  if (!policy || policy.allowed.length === 0) return true;
  return policy.allowed.includes(target);
}

export function resolveBaseModeForExpert(
  current: BaseMode,
  policy: ExpertBaseModePolicy | undefined | null,
): BaseMode {
  if (!policy || policy.allowed.length === 0) return current;
  if (policy.allowed.includes(current)) return current;
  if (policy.preferred && policy.allowed.includes(policy.preferred)) {
    return policy.preferred;
  }
  return policy.allowed[0] ?? "agent";
}

export type ExpertRoleGrant = {
  /** Private tool names (declared in `privateTools`) visible to this role. */
  tools?: string[];
  /** Private MCP server ids (declared in `privateMcpServers`) visible to this role. */
  mcp?: string[];
  /** Private skill ids/paths (declared in `skills`) visible to this role. */
  skills?: string[];
};

export type ExpertSubagentRoleSpec = {
  name: string;
  description: string;
  prompt?: string;
  promptFile?: string;
  /** Builtin tools (Read, Glob, Grep, Edit, Write, Bash, BrowserPreview). */
  builtinTools?: string[];
  /** Optional explicit private tool/MCP/skill grants; merged with `roles[name]`. */
  tools?: string[];
  mcp?: string[];
  skills?: string[];
  model?: string;
  thinkingLevel?: string;
};

export type ExpertPrivateToolSpec = {
  name: string;
  description: string;
  risk?: "low" | "medium" | "high";
  planSafeActions?: string[];
  schema?: Record<string, unknown>;
};

export type ExpertPrivateMcpSpec = {
  id: string;
  label?: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string | { setting: string }>;
  headers?: Record<string, string | { setting: string }>;
};

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * Stable wire tool name for a tool exposed by an Expert's private MCP server.
 * Prefixed with `expert_mcp_` so it never collides with global MCP/plugin tools
 * and remains a valid JS identifier for QuickJS PTC `tools.*` projection.
 * Names exceeding 64 characters are truncated to 55 chars + `_` + 8-hex hash
 * to stay within OpenAI/Anthropic function-name limits.
 */
export function expertPrivateMcpToolWireName(
  pluginId: string,
  expertId: string,
  serverId: string,
  toolName: string,
): string {
  const norm = (s: string) => s.replace(/[^A-Za-z0-9_]/g, "_");
  const full = `expert_mcp_${norm(pluginId)}_${norm(expertId)}_${norm(serverId)}_${norm(toolName)}`;
  if (full.length <= 64) return full;
  const hash = fnv1a32Hex(`${pluginId}\0${expertId}\0${serverId}\0${toolName}`);
  return `${full.slice(0, 55)}_${hash}`;
}

/** Sidecar descriptor for a Session Expert private tool (`expert_*`). */
export type ExpertPrivateToolDescriptor = {
  name: string;
  fullName: string;
  description: string;
  risk: "low" | "medium" | "high";
  planSafeActions?: string[];
  schema: Record<string, unknown>;
  ptcBinding?: string;
  expertPrivate: true;
};

/** Sidecar descriptor for a tool discovered on an Expert private MCP server (`expert_mcp_*`). */
export type ExpertPrivateMcpToolDescriptor = {
  /** Declared private MCP server id from `privateMcpServers`. */
  serverId: string;
  /** Original tool name advertised by the private MCP server. */
  toolName: string;
  /** Globally scoped wire tool name (`expert_mcp_<plugin>_<expert>_<server>_<tool>`). */
  fullName: string;
  /** Human-readable tool description advertised by the private MCP server. */
  description: string;
  /** JSON Schema describing tool input parameters. */
  schema: Record<string, unknown>;
  /** Optional PTC sandbox binding token anchored to the active Expert instance generation. */
  ptcBinding?: string;
  /** Discriminator marking this descriptor as a Session Expert private MCP tool. */
  expertPrivateMcp: true;
};

/** Sidecar descriptor for a private skill scoped to an Expert role. */
export type ExpertSidecarSkillDescriptor = {
  id: string;
  name: string;
  description: string;
};

/** Per-role private capability grant transferred from Electron Main to `agent-runtime`. */
export type ExpertSidecarRoleGrant = {
  tools: ExpertPrivateToolDescriptor[];
  skills: ExpertSidecarSkillDescriptor[];
  mcp: string[];
  /** Discovered private MCP tools granted to this role (`expert_mcp_*`). */
  mcpTools?: ExpertPrivateMcpToolDescriptor[];
};

/** Expert-local subagent descriptor transferred from Electron Main to `agent-runtime`. */
export type ExpertSidecarLocalSubagent = {
  name: string;
  description: string;
  prompt: string;
  tools?: string[];
  model?: string;
  thinkingLevel?: string;
  expertRole: true;
};

/**
 * Strongly typed Session Expert turn-launch payload shared between Electron Main
 * (`expert-launch.ts`) and `agent-runtime` (`expert-finish-gate.ts` / `runtime.ts`).
 */
export type ExpertSidecarPayload = {
  pluginId: string;
  expertId: string;
  label: string;
  version: string;
  generation: string;
  systemPrompt?: string;
  checks: ExpertCheckSpec[];
  /** Private tools granted to `"main"` role. */
  mainPrivateTools: ExpertPrivateToolDescriptor[];
  /** Private MCP tools granted to `"main"` role (`expert_mcp_*`). */
  mainPrivateMcpTools?: ExpertPrivateMcpToolDescriptor[];
  /** Private skills granted to `"main"` role (stays outside QuickJS sandbox in PTC). */
  mainSkills: ExpertSidecarSkillDescriptor[];
  /** All private skills, tools, and MCP grants indexed by role name. */
  roleGrants: Record<string, ExpertSidecarRoleGrant>;
  inheritGlobalSubagents: boolean;
  localSubagents: ExpertSidecarLocalSubagent[];
};

export type ExpertCheckSpec = {
  id: string;
  appliesTo: ExpertCheckSurface[];
  required?: boolean;
  /** Guard against hung check callbacks (ms); defaults to 30_000 ms. */
  timeoutMs?: number;
};

export type ExpertVersionSpec = {
  version: string;
  entry?: string;
  prompt?: string;
  promptFile?: string;
  baseModes?: {
    allowed?: BaseMode[];
    preferred?: BaseMode;
  };
  subagents?: {
    inheritGlobal?: boolean;
    local?: ExpertSubagentRoleSpec[];
  };
  skills?: string[];
  privateTools?: ExpertPrivateToolSpec[];
  privateMcpServers?: ExpertPrivateMcpSpec[];
  /**
   * Role-scoped grants for `"main"` and each named local subagent.
   * All three private capability families (privateTools, privateMcpServers,
   * skills) are granted explicitly per role; undeclared roles cannot discover
   * or invoke them.
   */
  roles?: Record<string, ExpertRoleGrant>;
  checks?: ExpertCheckSpec[];
};

export type ExpertCatalogEntry = {
  pluginId: string;
  pluginName: string;
  expertId: string;
  label: string;
  description?: string;
  /** Host-validated safe data URI (`data:image/...;base64,...`) when declared by the plugin. */
  avatarUrl?: string;
  latestVersion: string;
  versions: string[];
  baseModes: ExpertBaseModePolicy;
};

export type ExpertUnavailableReason =
  | "plugin_uninstalled"
  | "plugin_disabled"
  | "expert_removed";

export type ExpertResolutionStatus =
  | {
      status: "exact";
      pluginId: string;
      pluginName?: string;
      expertId: string;
      version: string;
      label: string;
      description?: string;
      avatarUrl?: string;
      baseModes: ExpertBaseModePolicy;
    }
  | {
      status: "upgraded";
      pluginId: string;
      pluginName?: string;
      expertId: string;
      fromVersion: string;
      version: string;
      label: string;
      description?: string;
      avatarUrl?: string;
      baseModes: ExpertBaseModePolicy;
    }
  | {
      status: "unavailable";
      pluginId: string;
      expertId: string;
      boundVersion: string;
      reason: ExpertUnavailableReason;
    };

/**
 * Pure multi-version resolution for an already-bound historical session:
 * - Exact `boundVersion` present in plugin -> use `boundVersion` (breaking upgrade safety).
 * - `boundVersion` absent -> auto-upgrade to `latestVersion` (smooth upgrade).
 */
export function resolvePluginExpertVersion(
  availableVersions: ReadonlySet<string> | readonly string[],
  latestVersion: string,
  boundVersion: string,
): { mode: "exact"; version: string } | { mode: "upgraded"; fromVersion: string; version: string } {
  const versionSet =
    availableVersions instanceof Set
      ? availableVersions
      : new Set(availableVersions);
  if (versionSet.has(boundVersion)) {
    return { mode: "exact", version: boundVersion };
  }
  return { mode: "upgraded", fromVersion: boundVersion, version: latestVersion };
}

export type ExpertCheckAttemptSummary = {
  attempt: number;
  checkId: string;
  action: "accept" | "revise" | "requestConfirmation" | "blocked";
  reason?: string;
  evidence?: string;
  timestamp: number;
};

export type BeforeTurnFinishCandidate = {
  assistantText?: string;
  planFilePath?: string;
  planMarkdown?: string;
  planTitle?: string;
  stageSummary?: string;
  stageArtifacts?: Record<string, string>;
  /** Digest identifying this candidate for deduplication across check hooks. */
  candidateDigest?: string;
};

export type BeforeTurnFinishContext = {
  sessionId: string;
  turnId: string;
  surface: ExpertCheckSurface;
  checkId: string;
  revisionCount: number;
  history: ExpertCheckAttemptSummary[];
  candidate: BeforeTurnFinishCandidate;
  usage: {
    inputTokens: number;
    outputTokens: number;
    elapsedMs: number;
  };
  /** User response when resuming immediately after `requestConfirmation`. */
  confirmationReply?: {
    confirmationId: string;
    actionId: string;
    note?: string;
  };
};

export type ExpertConfirmationAction = {
  id: string;
  label: string;
  variant?: "primary" | "secondary" | "danger";
  allowNote?: boolean;
};

export type ExpertConfirmationSpec = {
  title: string;
  summary: string;
  previewFilePath?: string;
  actions: ExpertConfirmationAction[];
};

export type BeforeTurnFinishDecision =
  | { action: "accept"; summary?: string; evidence?: string }
  | { action: "revise"; message: string; reason?: string; evidence?: string }
  | { action: "requestConfirmation"; confirmation: ExpertConfirmationSpec }
  | { action: "blocked"; reason: string; details?: string };

export type ExpertConfirmationStatus =
  | "pending"
  | "resolved"
  | "interrupted"
  | "cancelled";

export type ExpertConfirmationKind =
  | "expert_confirmation"
  | "revision_loop_guard";

export type ExpertConfirmationRequest = {
  confirmationId: string;
  sessionId: string;
  turnId: string;
  checkId: string;
  pluginId: string;
  expertId: string;
  expertLabel: string;
  expertVersion: string;
  kind: ExpertConfirmationKind;
  title: string;
  summary: string;
  previewFilePath?: string;
  actions: ExpertConfirmationAction[];
  status: ExpertConfirmationStatus;
  selectedActionId?: string;
  note?: string;
  createdAt: string;
  resolvedAt?: string;
};

export type ExpertConfirmationResolution = {
  confirmationId: string;
  sessionId: string;
  actionId: string;
  note?: string;
};

export type TaskEnterPlanRequest = {
  sessionId: string;
  filePath?: string;
};

export type TaskExitPlanRequest = {
  sessionId: string;
};

export type TaskStartGoalRequest = {
  sessionId: string;
  objective: string;
  acceptance?: string | null;
  maxTurns?: number | null;
};

export type TaskSlotMutationResult = {
  ok: boolean;
  task: SessionTaskSlot;
  errorCode?: string;
  message?: string;
};
