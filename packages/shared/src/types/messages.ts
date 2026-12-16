import type { AppError } from "../errors.js";
/** Shared public types grouped by the owning application domain. */
import type { SessionMessageOrigin } from "../session-collaboration.js";
import type { PlanHistoryEntry } from "./plans.js";

export type UiMessageRole = "user" | "assistant" | "system" | "tool";

/** Minimal provenance for an accepted Live Voice work input. */
export type VoiceOrigin = {
  callId: string;
  operationId: string;
};

export type MessageUsageCost = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
};

export type ModelCall = {
  durationMs: number;
  firstTokenMs?: number;
  stopReason?: "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred";
};

export type UsageProvenance = {
  modelCall?: ModelCall;
  /** Identifies one physical request, not a tool, artifact, or logical retry group. */
  operationId?: string;
  usageOrigin?: "pi" | "legacy";
  costStatus?: "reported" | "estimated" | "unknown";
  /** Physical billing binding, not a virtual model alias. */
  providerId?: string;
  modelId?: string;
};

export type MessageUsage = UsageProvenance & {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  /** Context window recorded for this historical provider request. */
  contextWindowTokens?: number;
  totalTokens: number;
  cost?: MessageUsageCost;
  aggregation?: "operation" | "aggregate";
  /** Atomic records included in this rollup; never recursively nested. */
  operations?: UsageOperation[];
};

export type UsageOperation = Omit<MessageUsage, "operations" | "aggregation"> & {
  operationId: string;
};

/** One physical provider's share of a session's spend. */
export type ProviderUsageCost = {
  /** Desktop provider row; absent for legacy token-only turns. */
  providerId?: string;
  /** USD sum of the priced requests only. */
  total: number;
  pricedRequests: number;
  /** Priced requests whose total the provider billed rather than the catalog estimated. */
  reportedRequests: number;
  /** Requests with no usable price; `total` is a lower bound when nonzero. */
  unpricedRequests: number;
};

/** Host-owned cost rollup of every turn in one session (`session.usageCost`). */
export type SessionUsageCost = {
  sessionId: string;
  turnCount: number;
  requestCount: number;
  providers: ProviderUsageCost[];
};

export { addUsage, contextOccupancyTokens, withUsageIdentity } from "../message-usage.js";
export { summarizeModelCalls, summarizeMessageUsage, summarizeUsageRows } from "../model-statistics.js";

export type MessageAttachment = {
  localReference?: string;
  lineRange?: import("../file-line-reference.js").FileLineRange;
  kind: "image" | "file" | "session";
  name: string;
  /** Workspace-relative path, absolute scratch or project line-reference path, or a session id. */
  ref: string;
  mimeType?: string;
  size?: number;
  /**
   * Bounded excerpt of a referenced conversation, written by Electron main when
   * the prompt carries a `pi-desktop://session/<id>` link. The model reads it
   * with the user's message; other attachment kinds never carry it.
   */
  text?: string;
  /**
   * The `@path` text this attachment occupies inside the message content, when
   * the user placed it between words. The transcript renders the attachment at
   * that position instead of appending it after the text; absent means the
   * attachment follows the body (a formatted, expanded, or legacy message).
   */
  inlinePath?: string;
  /** Sidecar-only hydrated image data; never persisted or sent by the host. */
  data?: string;
};

/** Whether an attachment is a renderer-resolvable file or image reference. */
export function isRenderableAttachment(
  attachment: MessageAttachment,
): attachment is MessageAttachment & { kind: "image" | "file" } {
  return attachment.kind !== "session";
}

/** Estimated context footprint for one tool call and its returned result. */
export type ToolTokenUsage = {
  argumentTokens: number;
  resultTokens: number;
  totalTokens: number;
  estimated: true;
};

export type UiMessage = {
  id: string;
  /** Durable root conversation identity for display grouping, never authorization. */
  turnId?: string;
  /** Original item identifier from an imported transcript. */
  sourceItemId?: string;
  role: UiMessageRole;
  content: string;
  /** Internal model instructions/tool declarations; never a visible chat row. */
  modelSystem?: {
    version: 1;
    /** The following user input can have been persisted before runtime admission. */
    beforeMessageId?: string;
    afterMessageId?: string;
    /** Opaque JSON preserves section and schema key order across Host storage. */
    messageJson: string;
  };
  /** Authenticated agent-to-agent provenance; never inferred from message text. */
  sessionMessage?: SessionMessageOrigin;
  /** Present only on the durable user row created by a Live Voice operation. */
  voiceOrigin?: VoiceOrigin;
  /** Files or images associated with a user turn, kept separate from text. */
  attachments?: MessageAttachment[];
  /** Accepted input to an existing turn; Stop must preserve it after reload. */
  steering?: boolean;
  /** Model reasoning kept separate from the answer text. */
  thinking?: string;
  /** Imported reasoning is visible in the transcript and excluded from Pi's prompt history. */
  thinkingDisplayOnly?: boolean;
  /** Reasoning effort reported by an external source for this message's original turn. */
  reasoningEffort?: string;
  createdAt: string;
  status?: "streaming" | "complete" | "error" | "aborted";
  /** The provider cut off this text response at its output-token limit. */
  outputTruncated?: boolean;
  /** Provider/model that produced this assistant turn, when known. */
  modelId?: string;
  providerId?: string;
  /**
   * Concrete model the provider reports serving this turn, present only when
   * it differs from `modelId` (for example a router or fallback model).
   */
  responseModelId?: string;
  /** Token usage for the assistant turn, when the provider reported it. */
  usage?: MessageUsage;
  /** Elapsed assistant response duration used to calculate output throughput. */
  responseDurationMs?: number;
  /** Client-observed wait from issuing the model request to its first response event. */
  providerWaitMs?: number;
  /** Time spent streaming the model's thinking and answer after the first response event. */
  modelStreamDurationMs?: number;
  /** Output tokens used only for throughput when a stopped stream has no final usage. */
  responseOutputTokens?: number;
  /** Structured failure attached to the assistant turn that failed. */
  error?: AppError;
  /** Stable regenerate-family key shared across rewritten user prompts. */
  revisionRootId?: string;
  /** Total regenerate variants for this user root turn. */
  revisionCount?: number;
  /** 1-based active variant index for this user root turn. */
  activeRevision?: number;
  /**
   * Original text for an expanded slash template or explicit Skill invocation;
   * `content` holds the expanded text the model sees (D123, ADR 0219).
   */
  command?: string;
  /** Validated Skill tokens in `command`, using UTF-16 offsets. */
  skillMentions?: Array<{ start: number; end: number; id: string }>;
  /** Validated `@agent` tokens in `command`, using UTF-16 offsets (ADR 0346). */
  agentMentions?: Array<{ start: number; end: number; name: string }>;
  toolName?: string;
  toolCallId?: string;
  toolStatus?: "running" | "success" | "error" | "denied";
  toolArgs?: unknown;
  toolResult?: unknown;
  /** Renderer projection; never written back into canonical model evidence. */
  planHistory?: PlanHistoryEntry;
  /** Estimated tokens occupied by this tool call and its result. */
  toolUsage?: ToolTokenUsage;
  toolCompletedAt?: string;
  toolDurationMs?: number;
  isError?: boolean;
  /**
   * Set on rows produced inside a subagent: the `Task` tool call that spawned
   * the delegate. Two consequences (ADR 0062): the transcript nests these rows
   * under that call, and the parent model never sees them — only the `Task`
   * report enters its context.
   */
  parentToolCallId?: string;
  /** Immediate tool-call parent, independent of the owning Task/subagent. */
  nestedParentToolCallId?: string;
  /** Definition name of the subagent that produced this row. */
  agentName?: string;
  /**
   * Provider-hosted web search activity for this assistant turn, extracted
   * from the vendor stream by the pi-ai adapters. Present only when the
   * model binding opted into native web search and the provider actually
   * searched.
   */
  hostedSearch?: HostedSearch;
  /**
   * Opaque provider replay data for an assistant row: the signatures pi-ai
   * keeps on thinking/text blocks. Never shown; the runtime uses it to send a
   * restored history byte-for-byte as the live one, so a rebuilt runtime keeps
   * the prompt cache and the model's own reasoning.
   */
  providerReplay?: AssistantProviderReplay;
};

/**
 * Per-block replay metadata for one assistant message, in content order.
 * `length` is the UTF-16 length of the block's text; the texts themselves are
 * already stored as `thinking` and `content` (concatenated), so only the
 * boundaries and signatures are kept here.
 *
 * `toolCalls` keeps the signature a provider attached to a function call
 * (Gemini's `thoughtSignature`), keyed by call id. The calls themselves are
 * rebuilt from their tool rows, which carry the same id.
 */
export type AssistantProviderReplay = {
  version: 1;
  blocks: AssistantProviderReplayBlock[];
  toolCalls?: AssistantProviderReplayToolCall[];
};

/**
 * A text block's `signature` is pi-ai's `textSignature`: the Responses message
 * id or a Gemini thought signature. A thinking block's is the thinking
 * signature, redacted payload, encrypted reasoning item, or Completions
 * reasoning field name.
 */
export type AssistantProviderReplayBlock =
  | { type: "thinking"; length: number; signature?: string; redacted?: true }
  | { type: "text"; length: number; signature?: string };

export type AssistantProviderReplayToolCall = { id: string; signature: string };

/**
 * Normalized provider-hosted web search activity for one assistant message.
 * One message can run several search rounds server-side; each round is one
 * provider call (`server_tool_use` pair / `web_search_call` item) and renders
 * as its own transcript row.
 */
export type HostedSearch = {
  /** Aggregate of `rounds`: failed if any round failed, else searching while
   * any round is still in flight. */
  status: "searching" | "completed" | "failed";
  rounds: HostedSearchRound[];
  /**
   * Raw pi-ai hostedSearch content parts, in original block order. Display
   * uses `rounds`; convertMessages replay after a restart uses this. Absent
   * on transcripts written before the field existed — those rows still
   * render, but later turns cannot ground on the old search.
   */
  replay?: HostedSearchReplayBlock[];
};

/** One adapter-captured search block, stripped of streaming scratch. */
export type HostedSearchReplayBlock = {
  type: "hostedSearch";
  phase: string;
  blockId?: string;
  name?: string;
  input?: unknown;
  status?: string;
  isError?: boolean;
  wire?: unknown;
};

/** One provider search round, in the order the provider issued it. */
export type HostedSearchRound = {
  /** Stable key within the message: the provider block/item id when known. */
  id: string;
  status: "searching" | "completed" | "failed";
  /**
   * What the provider did this round. Responses `web_search_call` actions map
   * `search`/`open_page`/`find_in_page` onto these; an Anthropic
   * `web_fetch` server tool use is an `openPage`. Absent means a plain search.
   */
  kind?: "search" | "openPage" | "findInPage";
  /** The search query (or the in-page pattern for `findInPage`). */
  query?: string;
  /** The page a round opened, for `openPage`/`findInPage`. */
  url?: string;
  sources: HostedSearchSource[];
};

export type HostedSearchSource = {
  url: string;
  title?: string;
};

/** Terminal outcome of one background subagent run. TaskStop adds its own
 * `stopped` projection at the delegation registry layer. */
export type SubagentRunStatus =
  | "completed"
  | "failed"
  | "aborted"
  | "timed_out";

/** Maximum number of Unicode code points accepted for a user-defined title. */
export const MAX_SESSION_TITLE_LENGTH = 80;
