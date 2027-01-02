/**
 * Public Plugin SDK contract for multi-version Session Experts, controlled
 * per-session mutable state, private tools/MCP/skills with role grants,
 * pre-completion checks (`beforeTurnFinish`), and declarative business
 * confirmations (`requestConfirmation`).
 */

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
  /** Display-only translations, keyed by locale (`en` and `zh-CN`), shared by all versions. */
  i18n?: Record<string, { label?: string; description?: string }>;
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

export {
  isValidExpertAvatarPath,
  validateExpertContributions,
} from "./experts-validation.js";
