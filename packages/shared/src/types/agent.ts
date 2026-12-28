/** Shared public types grouped by the owning application domain. */
import type { AppError } from "../errors.js";
import type { PlanExecution, PlanningStateEvent } from "./plans.js";
import type { ContextCompactionFallback, ContextCompactionMark, ContextCompactionReason } from "./sessions.js";
import type { AgentStatus } from "./sessions.js";
import type { MessageUsage, ToolTokenUsage, UiMessage, VoiceOrigin } from "./messages.js";
import type { PermissionDecision, Risk } from "./permissions.js";
import type { RacpPermissionMode } from "../racp.js";
import type {
  ExpertConfirmationRequest,
  ExpertConfirmationStatus,
  SessionTaskSlot,
} from "../session-experts.js";

/** Renderer evidence, intersected with the actual submission at the local main-frame boundary. */
export type ComposerInputEvidence = { composerInputTargets?: string[] };

export type AgentPromptRequest = ComposerInputEvidence & {
  sessionId: string;
  content: string;
  /** Explicit user request to start a fresh builtin Goal, never inferred from text. */
  startGoal?: boolean;
  /** Explicit user request to start a Plan task on first send from a draft. */
  startPlan?: boolean;
  /** Host-owned collaboration delivery; its durable record supplies the input. */
  sessionMessageId?: string;
  /** Attachments are resolved by Electron main and never trusted by the sidecar. */
  attachments?: AgentPromptAttachment[];
  /**
   * When set, truncate the durable transcript to this many leading messages
   * before appending the new user turn. Used by regenerate / edit-resend so
   * the branch replaces the tail instead of stacking a duplicate turn.
   *
   * Prefer `truncateFromMessageId`: a count is only correct when the renderer
   * holds the entire history, and it is kept for older callers.
   */
  truncateBefore?: number;
  /**
   * Identity of the first message to drop. The host resolves it against its own
   * transcript, so a bounded window or a deduplicated renderer array cannot
   * shift the cut. Takes precedence over `truncateBefore`.
   */
  truncateFromMessageId?: string;
  /**
   * Renderer-chosen id for the new user message (D288). The renderer inserts
   * the row under this id before the host round trip, and the host persists
   * and echoes the durable row under the same id so the echo replaces the
   * optimistic row in place instead of adding a second one. Must be a UUID
   * that is not already in the session; anything else is ignored and the host
   * mints its own.
   */
  messageId?: string;
  /** Main-trusted source metadata for a Live Voice work admission. */
  voiceOrigin?: VoiceOrigin;
  /**
   * Renderer snapshot of the chat session visible when the prompt was sent.
   * Electron installs it before asynchronous turn setup for notification
   * suppression; missing, null, or mismatched values fail safe.
   */
  viewingSessionId?: string | null;
  /**
   * Per-turn permission ceiling (spec §7.3). Host-core records it on the
   * durable turn and applies the stricter of it and the current session mode
   * to every tool decision of that turn, including delegated work. It never
   * widens or rewrites the session setting. Absent means no ceiling; a value
   * the Host cannot record refuses the prompt.
   */
  permissionMode?: RacpPermissionMode;
  /**
   * Main-process scheduled dispatch only: binds the run claimed by the
   * scheduled runner to the durable turn as soon as `session.beginTurn`
   * admits it. Electron ignores it unless that runner already claimed the
   * id in this process, so a renderer or plugin cannot register run ids.
   */
  scheduledRunId?: string;
};

export type AgentPromptAttachment = {
  /** Main-owned selection id; metadata only, with no implicit file access. */
  localReference?: string;
  path: string;
  name: string;
  kind: "image" | "file";
  lineRange?: import("../file-line-reference.js").FileLineRange;
  mimeType?: string;
  size?: number;
  /**
   * The `@path` text this attachment occupies inline in `content`. Electron main
   * fills it for an attachment the user's draft placed between words, so the
   * runtime keeps the image block at that position instead of trailing the
   * prompt text. Absent for older callers and formatted messages.
   */
  inlinePath?: string;
};

export type AgentSteerRequest = Pick<
  AgentPromptRequest,
  "sessionId" | "content" | "attachments" | "messageId" | "voiceOrigin" | "composerInputTargets"
> & {
  expectedTurnId: string;
};

export type AgentPromptResponse = {
  accepted: boolean;
  turnId: string;
};

export type AgentExecuteApprovedPlanRequest = {
  sessionId: string;
  turnId: string;
  execution: PlanExecution;
};

export type AgentExecuteApprovedPlanResponse = {
  accepted: boolean;
  turnId: string;
};

export type AgentAbortScope = "turn" | "all";

export type AgentAbortRequest = {
  sessionId: string;
  turnId?: string;
  /** "turn" (default) aborts only the main turn; "all" also stops background subagents and commands. */
  scope?: AgentAbortScope;
};

/** Request a stop at the next completed agent turn boundary. */
export type AgentStopRequest = {
  sessionId: string;
  turnId?: string;
};

export type AgentStopResponse = {
  requested: boolean;
};

/** One entry of the Host-owned turn queue as the renderer mirrors it (D386). */
export type QueuedTurnSummary = {
  id: string;
  sessionId: string;
  content: string;
  startGoal?: boolean;
  sessionMessageId?: string;
  userMessageId?: string;
  deliveryUncertain?: boolean;
  voiceOrigin?: VoiceOrigin;
  attachments?: AgentPromptAttachment[];
  position: number;
  /** Set only for promoted entries; entries arrive in delivery order. */
  priority?: number;
  /** The immediate promotion fell back to an ordinary waiting row. */
  promotion?: "degraded";
  createdAt: string;
};

export type AgentQueuePushRequest = ComposerInputEvidence & {
  /** Admit this draft with the same priority as a manually promoted row. */
  immediateSend?: boolean;
  sessionId: string;
  content: string;
  startGoal?: boolean;
  sessionMessageId?: string;
  userMessageId?: string;
  voiceOrigin?: VoiceOrigin;
  attachments?: AgentPromptAttachment[];
  idempotencyKey?: string;
};

export type AgentQueueChangedEvent = {
  sessionId: string;
  entries: QueuedTurnSummary[];
};

export type AgentCompactRequest = {
  sessionId: string;
};

export type AgentCompactResponse = {
  accepted: boolean;
};

export type ToolPermissionRequest = {
  requestId: string;
  sessionId: string;
  /** Originating runtime turn when known; not necessarily the session's current turn. */
  turnId?: string;
  toolCallId: string;
  toolName: string;
  argsPreview: unknown;
  risk: Risk;
  reason: string;
  /** Subagent that asked, when the call came from a delegate (ADR 0062). */
  agentName?: string;
  /** `Task` call that spawned the asking delegate. */
  parentToolCallId?: string;
  /** Immediate tool parent when this request came from nested execution. */
  nestedParentToolCallId?: string;
};

export type ToolPermissionResolution = {
  requestId: string;
  decision: PermissionDecision;
};

/** A selectable asktool answer: a plain label or a label with supporting copy. */
export type AskToolOption =
  | string
  | {
      label: string;
      description?: string;
    };

/** Maximum length of one asktool prompt, counted in Unicode code points. */
export const MAX_ASK_TOOL_QUESTION_CHARS = 300;

export function isAskToolQuestionWithinLimit(question: string): boolean {
  let characterCount = 0;
  for (const _character of question) {
    if (characterCount >= MAX_ASK_TOOL_QUESTION_CHARS) return false;
    characterCount += 1;
  }
  return true;
}

/** Normalize a model-provided asktool option and discard malformed/empty values. */
export function normalizeAskToolOption(value: unknown): AskToolOption | undefined {
  if (typeof value === "string") {
    const label = value.trim();
    return label || undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const option = value as Record<string, unknown>;
  const label = typeof option.label === "string" ? option.label.trim() : "";
  if (!label) return undefined;
  const description =
    typeof option.description === "string" ? option.description.trim() : "";
  return description ? { label, description } : { label };
}

export function askToolOptionLabel(option: AskToolOption): string {
  return typeof option === "string" ? option : option.label;
}

export function askToolOptionDescription(
  option: AskToolOption,
): string | undefined {
  if (typeof option === "string") return undefined;
  const description = option.description?.trim();
  return description || undefined;
}

/** A model-created question shown in the inline asktool card. */
export type AskToolQuestion = {
  question: string;
  options: AskToolOption[];
  multiSelect?: boolean;
};

export type AskToolRequest = {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  questions: AskToolQuestion[];
};

/**
 * Every interactive request one session is currently waiting on. Host state,
 * not connection state: a renderer that reloaded reads this instead of holding
 * a card that no longer exists, and it stays empty for a session with nothing
 * pending.
 */
export type PendingInteractiveRequests = {
  asks: AskToolRequest[];
  permissions: ToolPermissionRequest[];
  confirmations?: ExpertConfirmationRequest[];
};

/** `null` means the user skipped that question or declined the whole prompt. */
export type AskToolResolution = {
  requestId: string;
  sessionId: string;
  answers: Array<string[] | null>;
};

/** Stable model-facing serialization for one asktool result. */
export function formatAskToolOutput(
  questions: AskToolQuestion[],
  answers: Array<string[] | null>,
): string {
  return questions
    .map((question, index) => {
      const answer = answers[index]?.join("、") ?? "";
      return `${question.question}：${answer}`;
    })
    .join("\n---\n");
}

export type AgentEvent =
  | { type: "agent_start" }
  | { type: "agent_end"; messageIds: string[] }
  | { type: "request_idle" }
  | { type: "turn_start" }
  | { type: "usage"; usage: MessageUsage }
  | { type: "subagent_usage"; delegationId: string; originTurnId?: string; usage: MessageUsage }
  | { type: "turn_end"; subagentUsage?: MessageUsage }
  | { type: "message_start"; message: UiMessage }
  | {
      type: "message_update";
      message: UiMessage;
      deltaText?: string;
      deltaThinking?: string;
      /**
       * Append-only streaming frame. Growing `content` / `thinking` are omitted
       * from `message`; apply `deltaText` / `deltaThinking` onto the live row.
       * Snapshot replacements omit this field and still carry a full `message`.
       */
      stream?: "delta";
      resetText?: boolean;
      resetThinking?: boolean;
    }
  | { type: "message_end"; message: UiMessage; precedingAssistant?: UiMessage; replacesMessageId?: string }
  | { type: "user_message_persisted"; optimisticMessageId: string; message: UiMessage }
  | { type: "tool_start"; toolCallId: string; toolName: string; args: unknown }
  | { type: "tool_update"; toolCallId: string; partialResult?: unknown }
  | {
      type: "tool_end";
      toolCallId: string;
      result: unknown;
      isError?: boolean;
      toolUsage?: ToolTokenUsage;
    }
  | ({ type: "planning_state" } & Omit<PlanningStateEvent, "sessionId">)
  | { type: "tool_permission_request"; request: ToolPermissionRequest }
  | { type: "asktool_request"; request: AskToolRequest }
  | { type: "expert_confirmation_request"; request: ExpertConfirmationRequest }
  | {
      type: "expert_confirmation_resolved";
      confirmationId: string;
      status: ExpertConfirmationStatus;
      actionId?: string;
      note?: string;
    }
  | { type: "session_task_changed"; task: SessionTaskSlot }
  | {
      type: "compaction_start";
      reason: ContextCompactionReason;
    }
  | {
      type: "compaction_end";
      reason: ContextCompactionReason;
      ok: boolean;
      tokensBefore?: number;
      firstKeptMessageId?: string;
      willRetry: boolean;
      fallback?: ContextCompactionFallback;
      /** Present when a checkpoint was installed: it feeds the transcript row
       * and the context inspector. */
      mark?: ContextCompactionMark;
      error?: { code: string; message: string };
    }
  | { type: "error"; error: AppError }
  | { type: "status"; status: AgentStatus };

export type AgentEventEnvelope = {
  requestPending?: boolean;
  requestTurnIds?: string[];
  sessionId: string;
  turnId?: string;
  ts: number;
  event: AgentEvent;
  /**
   * Set on every event emitted from inside a subagent (ADR 0062): the `Task`
   * tool call that owns the delegate. Main tags persisted rows with it and
   * skips the turn-lifecycle handling that belongs to the parent alone.
   */
  parentToolCallId?: string;
  /** Immediate nested-tool parent; never identifies subagent ownership. */
  nestedParentToolCallId?: string;
  /** Definition name of the emitting subagent. */
  agentName?: string;
};

/** Live status snapshot of a subagent owned by the sidecar scheduler. */
export type SubagentLiveSummary = {
  delegationId: string;
  sessionId: string;
  agentName: string;
  status: "running" | "completed" | "failed" | "stopped" | "aborted" | "timed_out";
  modelId?: string;
  thinkingLevel?: string;
  turns: number;
  toolCalls: number;
  phase?: string;
  activeTool?: string;
  startedAt: number;
  completedAt?: number;
  parentToolCallId?: string;
  taskTurnId?: string;
  stopRequested?: boolean;
  error?: string;
  errorCode?: string;
  /** Main-only delivery evidence, not another execution status. */
  issue?: "outcome_unconfirmed" | "delivery_unconfirmed" | "report_missing" | "delivery_rejected";
  deliveryErrorCode?: string;
  report?: string;
  reportKind?: SubagentDeliveryItem["reportKind"];
};

/** Settled subagent report queued for automatic delivery to the main agent. */
export type SubagentDeliveryItem = {
  delegationId: string;
  agentName: string;
  status: "completed" | "failed" | "stopped" | "aborted" | "timed_out";
  report: string;
  reportKind?: "final" | "partial" | "diagnostic";
  turns: number;
  toolCalls: number;
  durationMs: number;
  modelId?: string;
  parentToolCallId?: string;
  originTurnId?: string;
  error?: { code?: string; message: string; resumeId?: string; charactersProduced?: number };
};

/** Explicit user cancellation; omitted IDs select this session's running delegates. */
export type AgentStopSubagentsRequest = {
  sessionId: string;
  delegationIds?: string[];
  suppressDelivery?: boolean;
};

export type AgentStopSubagentsResponse = {
  pending: string[];
};
