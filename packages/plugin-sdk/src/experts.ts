/**
 * Public Plugin SDK contract for multi-version Session Experts, controlled
 * per-session mutable state, private tools/MCP/skills with role grants,
 * pre-completion checks (`beforeTurnFinish`), and declarative business
 * confirmations (`requestConfirmation`).
 */
import { validateMcpServer } from "./mcp-config.js";

/** Supported orthogonal base execution modes a Session Expert may allow or prefer. */
export const EXPERT_BASE_MODES = ["agent", "ptc"] as const;

/** Base execution mode union (`"agent"` or `"ptc"`). */
export type ExpertBaseMode = (typeof EXPERT_BASE_MODES)[number];

/** Commit surfaces where an Expert's `beforeTurnFinish` check hook may execute. */
export const EXPERT_CHECK_SURFACES = [
  "delivery",
  "planDraft",
  "goalStage",
] as const;

/** Union of supported `beforeTurnFinish` interception surfaces. */
export type ExpertCheckSurface = (typeof EXPERT_CHECK_SURFACES)[number];

/** Allowed format for a Session Expert contribution `id` within a plugin. */
export const EXPERT_ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;

/** Allowed format for a Session Expert version key inside `versions`. */
export const EXPERT_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Allowed format for Expert-scoped identifiers (private tools, subagent roles, check IDs, role keys). */
export const EXPERT_IDENTIFIER_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/** Prototype-pollution keys forbidden in all Expert identifier and record-key positions. */
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Explicit private capability grant scoped to a single role (`"main"` or a
 * declared local subagent name). Capabilities not granted to a role are hidden
 * from that role at both discovery and invocation time.
 */
export type PluginExpertRoleGrant = {
  /** Private tool names (declared in `privateTools`) visible to this role. */
  tools?: string[];
  /** Private MCP server IDs (declared in `privateMcpServers`) visible to this role. */
  mcp?: string[];
  /** Private skill relative paths (declared in `skills`) visible to this role. */
  skills?: string[];
};

/**
 * Local subagent role declared exclusively inside an Expert version.
 * Local subagents receive only the builtin tools and explicit private grants
 * configured for their role.
 */
export type PluginExpertSubagentContrib = {
  /** Role identifier matching `EXPERT_IDENTIFIER_PATTERN` (cannot be `"main"`). */
  name: string;
  /** Concise description used by the parent agent when deciding whether to delegate. */
  description: string;
  /** Optional inline system prompt for the delegated subagent. */
  prompt?: string;
  /** Optional plugin-relative path to a markdown/text prompt file for the subagent. */
  promptFile?: string;
  /** Optional allowlist of built-in host tools exposed to this subagent. */
  builtinTools?: string[];
  /** Optional inline private tool grants merged with `roles[name].tools`. */
  tools?: string[];
  /** Optional inline private MCP server grants merged with `roles[name].mcp`. */
  mcp?: string[];
  /** Optional inline private skill grants merged with `roles[name].skills`. */
  skills?: string[];
  /** Optional preferred model key or alias for this subagent. */
  model?: string;
  /** Optional preferred reasoning/thinking level for this subagent. */
  thinkingLevel?: string;
};

/**
 * Private agent tool scoped strictly to this Expert version and exposed only to
 * roles that grant it in `roles` (or `"main"` by default when `roles` is omitted).
 */
export type PluginExpertPrivateToolContrib = {
  /** Tool identifier matching `EXPERT_IDENTIFIER_PATTERN`, unique after wire normalization. */
  name: string;
  /** Human- and model-readable explanation of what the tool does. */
  description: string;
  /** Risk classification influencing host approval policy (defaults to `"medium"`). */
  risk?: "low" | "medium" | "high";
  /** Action enum values permitted while a Plan or Goal task is active. */
  planSafeActions?: string[];
  /** JSON Schema object describing the tool's expected arguments. */
  schema?: Record<string, unknown>;
};

/**
 * Private MCP server scoped strictly to this Expert version.
 * Shape aligns with top-level `PluginMcpServerContrib` and is validated with `validateMcpServer`.
 */
export type PluginExpertPrivateMcpContrib = {
  /** Private MCP server identifier matching `EXPERT_IDENTIFIER_PATTERN`, unique per Expert version. */
  id: string;
  /** Optional human-readable display label for the private MCP server. */
  label?: string;
  /** Transport mechanism used to connect to the MCP server. */
  transport: "stdio" | "http";
  /** For `stdio` transport: bare executable on `PATH` or plugin-relative command path. */
  command?: string;
  /** For `stdio` transport: command-line arguments passed to `command`. */
  args?: string[];
  /** For `stdio` transport: literal strings or `{ setting: "<key>" }` plugin setting references. */
  env?: Record<string, string | { setting: string }>;
  /** For `http` transport: absolute `http://` or `https://` endpoint URL without embedded credentials. */
  url?: string;
  /** For `http` transport: literal strings or `{ setting: "<key>" }` plugin setting references. */
  headers?: Record<string, string | { setting: string }>;
};

/**
 * Pre-completion check registration evaluated by the host at the configured
 * irreversible commit surfaces (`delivery`, `planDraft`, `goalStage`).
 */
export type PluginExpertCheckContrib = {
  /** Check identifier matching `EXPERT_IDENTIFIER_PATTERN`, matching a handler in `ExpertModule.checks`. */
  id: string;
  /** Non-empty list of commit surfaces where this check runs. */
  appliesTo: ExpertCheckSurface[];
  /** When `true` (default), check execution errors block completion instead of failing open. */
  required?: boolean;
  /** Optional per-invocation check timeout in milliseconds (host clamps to safe upper bound). */
  timeoutMs?: number;
};

/**
 * Single immutable or smoothly-upgradable version definition of a Session Expert.
 */
export type PluginExpertVersionContrib = {
  /** Optional plugin-relative JS/MJS module exporting an `ExpertModule` (via `defineExpert`). */
  entry?: string;
  /** Optional inline system prompt appended for sessions bound to this Expert version. */
  prompt?: string;
  /** Optional plugin-relative prompt file appended for sessions bound to this Expert version. */
  promptFile?: string;
  /** Allowed and preferred orthogonal base modes (`"agent"`, `"ptc"`). */
  baseModes?: {
    /** Non-empty subset of `EXPERT_BASE_MODES` allowed for this Expert version. */
    allowed?: ExpertBaseMode[];
    /** Preferred base mode (must be included in `allowed`). */
    preferred?: ExpertBaseMode;
  };
  /** Subagent delegation policy and Expert-local subagent role declarations. */
  subagents?: {
    /** Whether global/workspace subagents remain visible alongside local roles (defaults to `true`). */
    inheritGlobal?: boolean;
    /** Expert-private subagent roles scoped to this version. */
    local?: PluginExpertSubagentContrib[];
  };
  /** Plugin-relative paths to private skill documents scoped to this Expert version. */
  skills?: string[];
  /** Private tools implemented by `entry` and scoped to this Expert version. */
  privateTools?: PluginExpertPrivateToolContrib[];
  /** Private MCP servers started on demand and scoped to this Expert version. */
  privateMcpServers?: PluginExpertPrivateMcpContrib[];
  /**
   * Explicit per-role grants for `"main"` and each named local subagent.
   * All three private capability families (`privateTools`, `privateMcpServers`,
   * `skills`) are granted explicitly by role declaration.
   */
  roles?: Record<string, PluginExpertRoleGrant>;
  /** Ordered list of pre-completion checks evaluated before committing outputs. */
  checks?: PluginExpertCheckContrib[];
};

/**
 * Top-level Session Expert declaration in `manifest.contributes.experts`.
 * Requires the `"agent.expert"` permission in `manifest.permissions`.
 */
export type PluginExpertContrib = {
  /** Stable identifier within this plugin (`^[a-z][a-z0-9._-]{0,63}$`). */
  id: string;
  /** Human-readable display label shown in the New Task Draft picker. */
  label: string;
  /** Optional short description explaining when to summon this Expert. */
  description?: string;
  /**
   * Optional relative path inside the plugin package to an Expert avatar image
   * (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, or `.svg`, <= 256 KiB).
   * Remote URLs and parent-directory traversal are rejected; omitted or failed
   * avatars fall back gracefully to the Expert's monogram.
   */
  avatar?: string;
  /** Latest version offered to new sessions (must exist as an own key in `versions`). */
  latest: string;
  /**
   * One or more version definitions inside this plugin:
   * - Smooth upgrade: publish only the new version so existing sessions upgrade automatically.
   * - Breaking upgrade: keep the previous version alongside `latest` so existing sessions keep running it.
   */
  versions: Record<string, PluginExpertVersionContrib>;
};

/**
 * Compact audit record of one prior `beforeTurnFinish` check attempt in the current turn.
 */
export type ExpertCheckAttemptSummary = {
  /** 1-based attempt counter within the current turn. */
  attempt: number;
  /** Check ID that produced this decision. */
  checkId: string;
  /** Decision action returned by the check handler. */
  action: "accept" | "revise" | "requestConfirmation" | "blocked";
  /** Optional short machine- or human-readable reason for the decision. */
  reason?: string;
  /** Optional supporting evidence summary recorded with the decision. */
  evidence?: string;
  /** Unix epoch timestamp in milliseconds when the decision was recorded. */
  timestamp: number;
};

/**
 * Context passed to an Expert's `beforeTurnFinish` check handler at an
 * irreversible commit surface (`delivery`, `planDraft`, or `goalStage`).
 */
export type ExpertBeforeTurnFinishContext = {
  /** Durable ID of the session running this turn. */
  sessionId: string;
  /** Durable ID of the active turn being evaluated. */
  turnId: string;
  /** Commit surface currently being gated. */
  surface: ExpertCheckSurface;
  /** Identifier of the currently executing check. */
  checkId: string;
  /** Number of revision cycles already executed within this turn. */
  revisionCount: number;
  /** Chronological summaries of earlier check attempts within this turn. */
  history: ExpertCheckAttemptSummary[];
  /** Candidate output awaiting commit at this surface. */
  candidate: {
    /** Latest assistant response text (present on `"delivery"`). */
    assistantText?: string;
    /** Workspace-relative or host path to the submitted plan file (present on `"planDraft"`). */
    planFilePath?: string;
    /** Markdown contents of the submitted plan draft (present on `"planDraft"`). */
    planMarkdown?: string;
    /** Title of the submitted plan draft (present on `"planDraft"`). */
    planTitle?: string;
    /** Summary of the completed Goal stage (present on `"goalStage"`). */
    stageSummary?: string;
    /** Named artifacts produced by the completed Goal stage (present on `"goalStage"`). */
    stageArtifacts?: Record<string, string>;
    /** Stable SHA-256 digest identifying this candidate across deduplicated checks. */
    candidateDigest?: string;
  };
  /** Accumulated resource usage for the active turn so far. */
  usage: {
    /** Total input tokens consumed in this turn. */
    inputTokens: number;
    /** Total output tokens produced in this turn. */
    outputTokens: number;
    /** Elapsed wall-clock time in milliseconds for this turn. */
    elapsedMs: number;
  };
  /** User's response when re-entering the check immediately after `requestConfirmation`. */
  confirmationReply?: {
    /** Unique ID of the resolved confirmation request. */
    confirmationId: string;
    /** ID of the `ExpertConfirmationAction` chosen by the user. */
    actionId: string;
    /** Optional free-form note supplied by the user when `allowNote` was enabled. */
    note?: string;
  };
};

/**
 * One interactive choice rendered on a declarative Expert confirmation card.
 */
export type ExpertConfirmationAction = {
  /** Action identifier echoed back in `confirmationReply.actionId`. */
  id: string;
  /** Button label shown to the user. */
  label: string;
  /** Visual emphasis variant for the action button. */
  variant?: "primary" | "secondary" | "danger";
  /** When `true`, allows attaching an optional user note alongside this action. */
  allowNote?: boolean;
};

/**
 * Declarative business confirmation prompt presented to the user by the host UI
 * when a check returns `{ action: "requestConfirmation", confirmation }`.
 */
export type ExpertConfirmationSpec = {
  /** Short title displayed in the confirmation card header. */
  title: string;
  /** Markdown or plain-text summary explaining what the user is confirming. */
  summary: string;
  /** Optional workspace-relative file path offered for quick preview. */
  previewFilePath?: string;
  /** Non-empty list of buttons the user may select to resolve the confirmation. */
  actions: ExpertConfirmationAction[];
};

/**
 * Decision returned by an Expert's `beforeTurnFinish` check handler:
 * - `"accept"`: allow the commit surface to proceed.
 * - `"revise"`: inject hidden Expert feedback into the same turn and request another pass.
 * - `"requestConfirmation"`: pause for an explicit user confirmation, then re-enter the check.
 * - `"blocked"`: fail/halt the commit surface with an explicit reason.
 */
export type ExpertBeforeTurnFinishDecision =
  | {
      /** Allow the candidate output to commit. */
      action: "accept";
      /** Optional short summary describing why the candidate passed. */
      summary?: string;
      /** Optional supporting evidence string recorded in check history. */
      evidence?: string;
    }
  | {
      /** Request an in-turn revision from the agent before committing. */
      action: "revise";
      /** Actionable feedback injected into the same turn for the agent to address. */
      message: string;
      /** Optional concise classification of why revision is required. */
      reason?: string;
      /** Optional supporting evidence string recorded in check history. */
      evidence?: string;
    }
  | {
      /** Pause and ask the user for a declarative business confirmation. */
      action: "requestConfirmation";
      /** Specification of the confirmation card rendered by the host. */
      confirmation: ExpertConfirmationSpec;
    }
  | {
      /** Block completion at this commit surface without further retries. */
      action: "blocked";
      /** Human-readable explanation of why completion was blocked. */
      reason: string;
      /** Optional extended diagnostic details shown alongside `reason`. */
      details?: string;
    };

/**
 * Controlled per-session mutable state API backed by Host Core
 * (`<dataDir>/session-experts/<sessionId>/state/`). State is isolated per
 * session and survives reloads without touching workspace files.
 */
export interface ExpertSessionStateApi {
  /** Read a JSON-serializable state value by key, or `undefined` if absent. */
  get<T = unknown>(key: string): Promise<T | undefined>;
  /** Persist a JSON-serializable state value under `key`. */
  set(key: string, value: unknown): Promise<void>;
  /** Delete a stored key if present (no-op when absent). */
  delete(key: string): Promise<void>;
  /** List all state keys currently stored for this session. */
  list(): Promise<string[]>;
  /** Read a UTF-8 state file scoped to this session, or `undefined` if absent. */
  readFile(name: string): Promise<string | undefined>;
  /** Write a UTF-8 state file scoped to this session. */
  writeFile(name: string, content: string): Promise<void>;
  /** Delete a UTF-8 state file scoped to this session if present. */
  deleteFile(name: string): Promise<void>;
}

/**
 * Runtime execution context supplied to Expert lifecycle hooks, private tool
 * handlers, and `beforeTurnFinish` check handlers.
 */
export interface ExpertRuntimeContext {
  /** Durable ID of the bound session. */
  readonly sessionId: string;
  /** Manifest ID of the plugin providing this Expert. */
  readonly pluginId: string;
  /** Expert ID within the plugin (`contributes.experts[*].id`). */
  readonly expertId: string;
  /** Resolved Expert version currently running for this session. */
  readonly version: string;
  /** Local workspace directory path when the session is bound to a project. */
  readonly workspacePath?: string;
  /** Per-session durable key-value and file state isolated to this session. */
  readonly state: ExpertSessionStateApi;
  /** Optional abort signal triggered when the turn or check is cancelled or times out. */
  readonly signal?: AbortSignal;
  /** Optional bounded read-only helper for inspecting a workspace-relative file. */
  readWorkspaceFile?(relativePath: string): Promise<string | undefined>;
}

/**
 * Handler signature for a declared pre-completion check (`contributes.experts[*].versions[*].checks`).
 */
export type ExpertBeforeTurnFinishHandler = (
  context: ExpertBeforeTurnFinishContext,
  runtime: ExpertRuntimeContext,
) => Promise<ExpertBeforeTurnFinishDecision> | ExpertBeforeTurnFinishDecision;

/**
 * Handler signature for a declared private tool (`contributes.experts[*].versions[*].privateTools`).
 */
export type ExpertPrivateToolHandler = (
  args: Record<string, unknown>,
  runtime: ExpertRuntimeContext,
) => Promise<unknown> | unknown;

/**
 * Default-exported module contract loaded from `PluginExpertVersionContrib.entry`.
 * Use {@link defineExpert} for full type inference when authoring Expert modules.
 */
export interface ExpertModule {
  /** Optional hook invoked once when this Expert version activates for a session. */
  onActivate?(ctx: ExpertRuntimeContext): Promise<void> | void;
  /** Optional hook invoked when this Expert instance is torn down or unloaded. */
  onDeactivate?(ctx: ExpertRuntimeContext): Promise<void> | void;
  /** Map of declared private tool names (`privateTools[*].name`) to handlers. */
  tools?: Record<string, ExpertPrivateToolHandler>;
  /** Map of declared check IDs (`checks[*].id`) to `beforeTurnFinish` handlers. */
  checks?: Record<string, ExpertBeforeTurnFinishHandler>;
}

/** Type-safe identity helper for defining a Session Expert module. */
export function defineExpert<T extends ExpertModule>(expert: T): T {
  return expert;
}

/** Maximum number of Experts a single plugin manifest may contribute. */
export const MAX_EXPERTS_PER_PLUGIN = 16;

/** Maximum number of coexisting versions a single Expert may declare. */
export const MAX_VERSIONS_PER_EXPERT = 16;

/** Maximum number of private tools an Expert version may declare. */
export const MAX_PRIVATE_TOOLS_PER_EXPERT_VERSION = 32;

/** Maximum number of private MCP servers an Expert version may declare. */
export const MAX_PRIVATE_MCP_PER_EXPERT_VERSION = 8;

/** Maximum number of `beforeTurnFinish` checks an Expert version may declare. */
export const MAX_CHECKS_PER_EXPERT_VERSION = 16;

/** Maximum number of local subagent roles an Expert version may declare. */
export const MAX_SUBAGENTS_PER_EXPERT_VERSION = 16;

/** Maximum file size in bytes (256 KiB) allowed for a packaged Expert avatar image. */
export const EXPERT_AVATAR_MAX_BYTES = 256 * 1024;

/** Supported file extensions for packaged Expert avatar images. */
export const EXPERT_AVATAR_EXTENSION_PATTERN = /\.(png|jpe?g|webp|gif|svg)$/i;

function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || value.includes("\0")) return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("/") || trimmed.startsWith("\\")) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return false;
  return !trimmed.split(/[\\/]/).some((segment) => segment === "..");
}

function isSafeIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    EXPERT_IDENTIFIER_PATTERN.test(value) &&
    !FORBIDDEN_KEYS.has(value)
  );
}

function normalizePrivateToolWireSuffix(toolName: string): string {
  return toolName.replace(/[^A-Za-z0-9_]/g, "_");
}

/**
 * Returns `true` when `value` is a safe plugin-relative path ending with a
 * supported Expert avatar image extension.
 */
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
  if (FORBIDDEN_KEYS.has(versionKey) || !EXPERT_VERSION_PATTERN.test(versionKey)) {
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
  const normalizedToolNames = new Map<string, string>();
  if (v.privateTools !== undefined) {
    if (!Array.isArray(v.privateTools)) return `${prefix}.privateTools must be an array`;
    if (v.privateTools.length > MAX_PRIVATE_TOOLS_PER_EXPERT_VERSION) {
      return `${prefix}.privateTools exceeds limit of ${MAX_PRIVATE_TOOLS_PER_EXPERT_VERSION}`;
    }
    for (const tool of v.privateTools) {
      if (!tool || typeof tool !== "object" || Array.isArray(tool) || typeof tool.name !== "string" || !tool.name.trim()) {
        return `${prefix}.privateTools entries require a non-empty name`;
      }
      if (!isSafeIdentifier(tool.name)) {
        return `${prefix}.privateTools["${tool.name}"] has invalid tool identifier`;
      }
      if (typeof tool.description !== "string" || !tool.description.trim()) {
        return `${prefix}.privateTools["${tool.name}"] requires a description`;
      }
      if (privateToolNames.has(tool.name)) {
        return `${prefix}.privateTools contains duplicate tool "${tool.name}"`;
      }
      const wireSuffix = normalizePrivateToolWireSuffix(tool.name);
      const existing = normalizedToolNames.get(wireSuffix);
      if (existing !== undefined) {
        return `${prefix}.privateTools contains colliding wire tool name "${tool.name}" (collides with "${existing}")`;
      }
      privateToolNames.add(tool.name);
      normalizedToolNames.set(wireSuffix, tool.name);
    }
  }

  const privateMcpIds = new Set<string>();
  const normalizedMcpIds = new Map<string, string>();
  if (v.privateMcpServers !== undefined) {
    if (!Array.isArray(v.privateMcpServers)) return `${prefix}.privateMcpServers must be an array`;
    if (v.privateMcpServers.length > MAX_PRIVATE_MCP_PER_EXPERT_VERSION) {
      return `${prefix}.privateMcpServers exceeds limit of ${MAX_PRIVATE_MCP_PER_EXPERT_VERSION}`;
    }
    for (const mcp of v.privateMcpServers) {
      const result = validateMcpServer(mcp);
      if (!result.ok) {
        return `${prefix}.privateMcpServers: ${result.error}`;
      }
      const server = result.server;
      if (FORBIDDEN_KEYS.has(server.id)) {
        return `${prefix}.privateMcpServers["${server.id}"] uses a forbidden identifier`;
      }
      if (server.label !== undefined && (typeof server.label !== "string" || !server.label.trim())) {
        return `${prefix}.privateMcpServers["${server.id}"].label must be a non-empty string`;
      }
      if (server.transport === "stdio") {
        if (server.command?.includes("\0") || server.args?.some((arg) => arg.includes("\0"))) {
          return `${prefix}.privateMcpServers["${server.id}"] must not contain NUL bytes`;
        }
      } else if (server.url) {
        if (server.url.includes("\0")) {
          return `${prefix}.privateMcpServers["${server.id}"] must not contain NUL bytes`;
        }
        const parsed = new URL(server.url);
        if (parsed.username || parsed.password) {
          return `${prefix}.privateMcpServers["${server.id}"] url must not contain embedded credentials`;
        }
      }
      if (privateMcpIds.has(server.id)) {
        return `${prefix}.privateMcpServers contains duplicate id "${server.id}"`;
      }
      const normalizedId = normalizePrivateToolWireSuffix(server.id);
      const existingId = normalizedMcpIds.get(normalizedId);
      if (existingId !== undefined) {
        return `${prefix}.privateMcpServers contains colliding server id "${server.id}" (collides with "${existingId}")`;
      }
      privateMcpIds.add(server.id);
      normalizedMcpIds.set(normalizedId, server.id);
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
      if (!role || typeof role !== "object" || Array.isArray(role) || typeof role.name !== "string" || !role.name.trim()) {
        return `${prefix}.subagents.local entries require a non-empty name`;
      }
      if (!isSafeIdentifier(role.name)) {
        return `${prefix}.subagents.local["${role.name}"] has invalid role identifier`;
      }
      if (role.name === "main") {
        return `${prefix}.subagents.local cannot use reserved role name "main"`;
      }
      if (localSubagentNames.has(role.name)) {
        return `${prefix}.subagents.local contains duplicate role "${role.name}"`;
      }
      if (role.prompt !== undefined && typeof role.prompt !== "string") {
        return `${prefix}.subagents.local["${role.name}"].prompt must be a string`;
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
    for (const roleName of Object.keys(v.roles)) {
      if (!isSafeIdentifier(roleName)) {
        return `${prefix}.roles contains invalid role key "${roleName}"`;
      }
      if (roleName !== "main" && !localSubagentNames.has(roleName)) {
        return `${prefix}.roles references unknown role "${roleName}"`;
      }
      const grant = (v.roles as Record<string, unknown>)[roleName];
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
      if (!check || typeof check !== "object" || Array.isArray(check) || typeof check.id !== "string" || !check.id.trim()) {
        return `${prefix}.checks entries require a non-empty id`;
      }
      if (!isSafeIdentifier(check.id)) {
        return `${prefix}.checks["${check.id}"] has invalid check identifier`;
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

/**
 * Validates the structural and security invariants of a plugin manifest's
 * `contributes.experts` array. Returns an error string on failure or `undefined` when valid.
 */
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
    if (
      typeof expert.id !== "string" ||
      FORBIDDEN_KEYS.has(expert.id) ||
      !EXPERT_ID_PATTERN.test(expert.id)
    ) {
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
