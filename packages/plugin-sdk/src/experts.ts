/**
 * Public Plugin SDK contract for multi-version Session Experts, controlled
 * per-session mutable state, private tools/MCP/skills with role grants,
 * pre-completion checks (`beforeTurnFinish`), and declarative business
 * confirmations (`requestConfirmation`).
 */

export const EXPERT_BASE_MODES = ["agent", "ptc"] as const;
export type ExpertBaseMode = (typeof EXPERT_BASE_MODES)[number];

export const EXPERT_CHECK_SURFACES = [
  "delivery",
  "planDraft",
  "goalStage",
] as const;
export type ExpertCheckSurface = (typeof EXPERT_CHECK_SURFACES)[number];

export const EXPERT_ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
export const EXPERT_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type PluginExpertRoleGrant = {
  /** Private tool names (declared in `privateTools`) visible to this role. */
  tools?: string[];
  /** Private MCP server ids (declared in `privateMcpServers`) visible to this role. */
  mcp?: string[];
  /** Private skill paths (declared in `skills`) visible to this role. */
  skills?: string[];
};

export type PluginExpertSubagentContrib = {
  name: string;
  description: string;
  prompt?: string;
  promptFile?: string;
  builtinTools?: string[];
  tools?: string[];
  mcp?: string[];
  skills?: string[];
  model?: string;
  thinkingLevel?: string;
};

export type PluginExpertPrivateToolContrib = {
  name: string;
  description: string;
  risk?: "low" | "medium" | "high";
  planSafeActions?: string[];
  schema?: Record<string, unknown>;
};

export type PluginExpertPrivateMcpContrib = {
  id: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
};

export type PluginExpertCheckContrib = {
  id: string;
  appliesTo: ExpertCheckSurface[];
  required?: boolean;
  timeoutMs?: number;
};

export type PluginExpertVersionContrib = {
  entry?: string;
  prompt?: string;
  promptFile?: string;
  baseModes?: {
    allowed?: ExpertBaseMode[];
    preferred?: ExpertBaseMode;
  };
  subagents?: {
    inheritGlobal?: boolean;
    local?: PluginExpertSubagentContrib[];
  };
  skills?: string[];
  privateTools?: PluginExpertPrivateToolContrib[];
  privateMcpServers?: PluginExpertPrivateMcpContrib[];
  /**
   * Explicit per-role grants for `"main"` and each named local subagent.
   * All three private capability families (privateTools, privateMcpServers,
   * skills) are granted explicitly by role declaration.
   */
  roles?: Record<string, PluginExpertRoleGrant>;
  checks?: PluginExpertCheckContrib[];
};

export type PluginExpertContrib = {
  /** Stable identifier within this plugin (`^[a-z][a-z0-9._-]{0,63}$`). */
  id: string;
  /** Human-readable display label shown in the New Task Draft picker. */
  label: string;
  description?: string;
  /**
   * Optional relative path inside the plugin package to an Expert avatar image
   * (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, or `.svg`, <= 256 KiB).
   * Remote URLs and parent-directory traversal are rejected; omitted or failed
   * avatars fall back gracefully to the Expert's monogram.
   */
  avatar?: string;
  /** Latest version offered to new sessions (must exist in `versions`). */
  latest: string;
  /**
   * One or more version definitions inside this plugin:
   * - Smooth upgrade: publish only the new version so existing sessions upgrade automatically.
   * - Breaking upgrade: keep the previous version alongside `latest` so existing sessions keep running it.
   */
  versions: Record<string, PluginExpertVersionContrib>;
};

export type ExpertCheckAttemptSummary = {
  attempt: number;
  checkId: string;
  action: "accept" | "revise" | "requestConfirmation" | "blocked";
  reason?: string;
  evidence?: string;
  timestamp: number;
};

export type ExpertBeforeTurnFinishContext = {
  sessionId: string;
  turnId: string;
  surface: ExpertCheckSurface;
  checkId: string;
  revisionCount: number;
  history: ExpertCheckAttemptSummary[];
  candidate: {
    assistantText?: string;
    planFilePath?: string;
    planMarkdown?: string;
    planTitle?: string;
    stageSummary?: string;
    stageArtifacts?: Record<string, string>;
    candidateDigest?: string;
  };
  usage: {
    inputTokens: number;
    outputTokens: number;
    elapsedMs: number;
  };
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

export type ExpertBeforeTurnFinishDecision =
  | { action: "accept"; summary?: string; evidence?: string }
  | { action: "revise"; message: string; reason?: string; evidence?: string }
  | { action: "requestConfirmation"; confirmation: ExpertConfirmationSpec }
  | { action: "blocked"; reason: string; details?: string };

/**
 * Controlled per-session mutable state API backed by Host Core
 * (`<dataDir>/session-experts/<sessionId>/state/`).
 */
export interface ExpertSessionStateApi {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  list(): Promise<string[]>;
  readFile(name: string): Promise<string | undefined>;
  writeFile(name: string, content: string): Promise<void>;
  deleteFile(name: string): Promise<void>;
}

export interface ExpertRuntimeContext {
  readonly sessionId: string;
  readonly pluginId: string;
  readonly expertId: string;
  readonly version: string;
  readonly workspacePath?: string;
  readonly state: ExpertSessionStateApi;
  readonly signal?: AbortSignal;
  readWorkspaceFile?(relativePath: string): Promise<string | undefined>;
}

export type ExpertBeforeTurnFinishHandler = (
  context: ExpertBeforeTurnFinishContext,
  runtime: ExpertRuntimeContext,
) => Promise<ExpertBeforeTurnFinishDecision> | ExpertBeforeTurnFinishDecision;

export type ExpertPrivateToolHandler = (
  args: Record<string, unknown>,
  runtime: ExpertRuntimeContext,
) => Promise<unknown> | unknown;

export interface ExpertModule {
  onActivate?(ctx: ExpertRuntimeContext): Promise<void> | void;
  onDeactivate?(ctx: ExpertRuntimeContext): Promise<void> | void;
  tools?: Record<string, ExpertPrivateToolHandler>;
  checks?: Record<string, ExpertBeforeTurnFinishHandler>;
}

export const MAX_EXPERTS_PER_PLUGIN = 16;
export const MAX_VERSIONS_PER_EXPERT = 16;
export const MAX_PRIVATE_TOOLS_PER_EXPERT_VERSION = 32;
export const MAX_PRIVATE_MCP_PER_EXPERT_VERSION = 8;
export const MAX_CHECKS_PER_EXPERT_VERSION = 16;
export const MAX_SUBAGENTS_PER_EXPERT_VERSION = 16;
export const EXPERT_AVATAR_MAX_BYTES = 256 * 1024;
export const EXPERT_AVATAR_EXTENSION_PATTERN = /\.(png|jpe?g|webp|gif|svg)$/i;

function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("\\")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false;
  return !trimmed.split(/[\\/]/).some((segment) => segment === "..");
}

export function isValidExpertAvatarPath(value: unknown): value is string {
  return isSafeRelativePath(value) && EXPERT_AVATAR_EXTENSION_PATTERN.test(value.trim());
}

function validateRoleGrant(
  roleName: string,
  grant: unknown,
  privateToolNames: Set<string>,
  privateMcpIds: Set<string>,
  skillSet: Set<string>,
  prefix: string,
): string | undefined {
  if (!grant || typeof grant !== "object" || Array.isArray(grant)) {
    return `${prefix}.roles.${roleName} must be an object`;
  }
  const g = grant as PluginExpertRoleGrant;
  if (g.tools !== undefined) {
    if (!Array.isArray(g.tools)) return `${prefix}.roles.${roleName}.tools must be an array`;
    for (const tool of g.tools) {
      if (typeof tool !== "string" || !privateToolNames.has(tool)) {
        return `${prefix}.roles.${roleName}.tools references undeclared private tool "${String(tool)}"`;
      }
    }
  }
  if (g.mcp !== undefined) {
    if (!Array.isArray(g.mcp)) return `${prefix}.roles.${roleName}.mcp must be an array`;
    for (const mcpId of g.mcp) {
      if (typeof mcpId !== "string" || !privateMcpIds.has(mcpId)) {
        return `${prefix}.roles.${roleName}.mcp references undeclared private MCP "${String(mcpId)}"`;
      }
    }
  }
  if (g.skills !== undefined) {
    if (!Array.isArray(g.skills)) return `${prefix}.roles.${roleName}.skills must be an array`;
    for (const skill of g.skills) {
      if (typeof skill !== "string" || !skillSet.has(skill)) {
        return `${prefix}.roles.${roleName}.skills references undeclared private skill "${String(skill)}"`;
      }
    }
  }
  return undefined;
}

function validateVersionContrib(
  expertId: string,
  versionKey: string,
  raw: unknown,
): string | undefined {
  const prefix = `contributes.experts["${expertId}"].versions["${versionKey}"]`;
  if (!EXPERT_VERSION_PATTERN.test(versionKey)) {
    return `${prefix} has invalid version key "${versionKey}"`;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return `${prefix} must be an object`;
  }
  const v = raw as PluginExpertVersionContrib;
  if (v.entry !== undefined && !isSafeRelativePath(v.entry)) {
    return `${prefix}.entry must be a safe relative path`;
  }
  if (v.promptFile !== undefined && !isSafeRelativePath(v.promptFile)) {
    return `${prefix}.promptFile must be a safe relative path`;
  }
  if (v.prompt !== undefined && typeof v.prompt !== "string") {
    return `${prefix}.prompt must be a string`;
  }
  if (v.baseModes !== undefined) {
    if (!v.baseModes || typeof v.baseModes !== "object" || Array.isArray(v.baseModes)) {
      return `${prefix}.baseModes must be an object`;
    }
    const allowed = v.baseModes.allowed;
    if (allowed !== undefined) {
      if (!Array.isArray(allowed) || allowed.length === 0) {
        return `${prefix}.baseModes.allowed must be a non-empty array`;
      }
      for (const mode of allowed) {
        if (!(EXPERT_BASE_MODES as readonly string[]).includes(mode)) {
          return `${prefix}.baseModes.allowed contains unsupported base mode "${String(mode)}"`;
        }
      }
    }
    if (v.baseModes.preferred !== undefined) {
      const effectiveAllowed: readonly ExpertBaseMode[] = allowed ?? EXPERT_BASE_MODES;
      if (!effectiveAllowed.includes(v.baseModes.preferred)) {
        return `${prefix}.baseModes.preferred must be included in baseModes.allowed`;
      }
    }
  }

  const privateToolNames = new Set<string>();
  if (v.privateTools !== undefined) {
    if (!Array.isArray(v.privateTools)) return `${prefix}.privateTools must be an array`;
    if (v.privateTools.length > MAX_PRIVATE_TOOLS_PER_EXPERT_VERSION) {
      return `${prefix}.privateTools exceeds limit of ${MAX_PRIVATE_TOOLS_PER_EXPERT_VERSION}`;
    }
    for (const tool of v.privateTools) {
      if (!tool || typeof tool !== "object" || typeof tool.name !== "string" || !tool.name.trim()) {
        return `${prefix}.privateTools entries require a non-empty name`;
      }
      if (typeof tool.description !== "string" || !tool.description.trim()) {
        return `${prefix}.privateTools["${tool.name}"] requires a description`;
      }
      if (privateToolNames.has(tool.name)) {
        return `${prefix}.privateTools contains duplicate tool "${tool.name}"`;
      }
      privateToolNames.add(tool.name);
    }
  }

  const privateMcpIds = new Set<string>();
  if (v.privateMcpServers !== undefined) {
    if (!Array.isArray(v.privateMcpServers)) return `${prefix}.privateMcpServers must be an array`;
    if (v.privateMcpServers.length > MAX_PRIVATE_MCP_PER_EXPERT_VERSION) {
      return `${prefix}.privateMcpServers exceeds limit of ${MAX_PRIVATE_MCP_PER_EXPERT_VERSION}`;
    }
    for (const mcp of v.privateMcpServers) {
      if (!mcp || typeof mcp !== "object" || typeof mcp.id !== "string" || !mcp.id.trim()) {
        return `${prefix}.privateMcpServers entries require an id`;
      }
      if (mcp.transport !== "stdio" && mcp.transport !== "http") {
        return `${prefix}.privateMcpServers["${mcp.id}"] transport must be "stdio" or "http"`;
      }
      if (privateMcpIds.has(mcp.id)) {
        return `${prefix}.privateMcpServers contains duplicate id "${mcp.id}"`;
      }
      privateMcpIds.add(mcp.id);
    }
  }

  const skillSet = new Set<string>();
  if (v.skills !== undefined) {
    if (!Array.isArray(v.skills)) return `${prefix}.skills must be an array`;
    for (const skill of v.skills) {
      if (!isSafeRelativePath(skill)) {
        return `${prefix}.skills entry "${String(skill)}" must be a safe relative path`;
      }
      skillSet.add(skill);
    }
  }

  const localSubagentNames = new Set<string>();
  if (v.subagents !== undefined) {
    if (!v.subagents || typeof v.subagents !== "object" || Array.isArray(v.subagents)) {
      return `${prefix}.subagents must be an object`;
    }
    const local = v.subagents.local ?? [];
    if (!Array.isArray(local)) return `${prefix}.subagents.local must be an array`;
    if (local.length > MAX_SUBAGENTS_PER_EXPERT_VERSION) {
      return `${prefix}.subagents.local exceeds limit of ${MAX_SUBAGENTS_PER_EXPERT_VERSION}`;
    }
    for (const role of local) {
      if (!role || typeof role !== "object" || typeof role.name !== "string" || !role.name.trim()) {
        return `${prefix}.subagents.local entries require a non-empty name`;
      }
      if (role.name === "main") {
        return `${prefix}.subagents.local cannot use reserved role name "main"`;
      }
      if (localSubagentNames.has(role.name)) {
        return `${prefix}.subagents.local contains duplicate role "${role.name}"`;
      }
      if (role.promptFile !== undefined && !isSafeRelativePath(role.promptFile)) {
        return `${prefix}.subagents.local["${role.name}"].promptFile must be a safe relative path`;
      }
      localSubagentNames.add(role.name);
    }
  }

  if (v.roles !== undefined) {
    if (!v.roles || typeof v.roles !== "object" || Array.isArray(v.roles)) {
      return `${prefix}.roles must be an object`;
    }
    for (const [roleName, grant] of Object.entries(v.roles)) {
      if (roleName !== "main" && !localSubagentNames.has(roleName)) {
        return `${prefix}.roles references unknown role "${roleName}"`;
      }
      const err = validateRoleGrant(
        roleName,
        grant,
        privateToolNames,
        privateMcpIds,
        skillSet,
        prefix,
      );
      if (err) return err;
    }
  }

  if (v.checks !== undefined) {
    if (!Array.isArray(v.checks)) return `${prefix}.checks must be an array`;
    if (v.checks.length > MAX_CHECKS_PER_EXPERT_VERSION) {
      return `${prefix}.checks exceeds limit of ${MAX_CHECKS_PER_EXPERT_VERSION}`;
    }
    const checkIds = new Set<string>();
    for (const check of v.checks) {
      if (!check || typeof check !== "object" || typeof check.id !== "string" || !check.id.trim()) {
        return `${prefix}.checks entries require a non-empty id`;
      }
      if (checkIds.has(check.id)) {
        return `${prefix}.checks contains duplicate id "${check.id}"`;
      }
      checkIds.add(check.id);
      if (!Array.isArray(check.appliesTo) || check.appliesTo.length === 0) {
        return `${prefix}.checks["${check.id}"].appliesTo must be a non-empty array`;
      }
      for (const surface of check.appliesTo) {
        if (!(EXPERT_CHECK_SURFACES as readonly string[]).includes(surface)) {
          return `${prefix}.checks["${check.id}"].appliesTo contains invalid surface "${String(surface)}"`;
        }
      }
    }
  }

  return undefined;
}

export function validateExpertContributions(experts: unknown): string | undefined {
  if (experts === undefined) return undefined;
  if (!Array.isArray(experts)) return "contributes.experts must be an array";
  if (experts.length > MAX_EXPERTS_PER_PLUGIN) {
    return `contributes.experts is limited to ${MAX_EXPERTS_PER_PLUGIN} entries`;
  }
  const expertIds = new Set<string>();
  for (const item of experts) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return "contributes.experts entries must be objects";
    }
    const expert = item as PluginExpertContrib;
    if (typeof expert.id !== "string" || !EXPERT_ID_PATTERN.test(expert.id)) {
      return `contributes.experts entry has invalid id "${String(expert.id)}"`;
    }
    if (expertIds.has(expert.id)) {
      return `duplicate expert id "${expert.id}" in contributes.experts`;
    }
    expertIds.add(expert.id);
    if (typeof expert.label !== "string" || !expert.label.trim()) {
      return `expert "${expert.id}" requires a non-empty label`;
    }
    if (expert.avatar !== undefined && !isValidExpertAvatarPath(expert.avatar)) {
      return `expert "${expert.id}".avatar must be a safe relative image path (.png, .jpg, .jpeg, .webp, .gif, .svg)`;
    }
    if (
      !expert.versions ||
      typeof expert.versions !== "object" ||
      Array.isArray(expert.versions)
    ) {
      return `expert "${expert.id}" requires a versions map`;
    }
    const versionKeys = Object.keys(expert.versions);
    if (versionKeys.length === 0) {
      return `expert "${expert.id}" must declare at least one version`;
    }
    if (versionKeys.length > MAX_VERSIONS_PER_EXPERT) {
      return `expert "${expert.id}" exceeds limit of ${MAX_VERSIONS_PER_EXPERT} versions`;
    }
    if (typeof expert.latest !== "string" || !Object.hasOwn(expert.versions, expert.latest)) {
      return `expert "${expert.id}".latest ("${String(expert.latest)}") must reference a declared version`;
    }
    for (const [ver, spec] of Object.entries(expert.versions)) {
      const err = validateVersionContrib(expert.id, ver, spec);
      if (err) return err;
    }
  }
  return undefined;
}
