import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isRecord } from "./agent-messages.js";

/**
 * `details` marker for a tail holding the real recent window rather than the
 * one-user-message list older checkpoints stored.
 */
export const COMPACTION_RETAINED_TAIL_SHAPE = "recent_window";
export const CODEX_USER_TAIL_SHAPE = "codex-users-v1";

/** Appended when one message alone exceeds the tail budget. */
export const CHECKPOINT_TRUNCATION_MARKER =
  "\n\n[checkpoint truncated: this message crossed the retained context budget]\n\n";

/**
 * Roles a retained tail may carry. Anything else in the range is skipped: a
 * tail is replayed straight into the model context, so only messages the
 * runtime produced belong in it.
 */
const RETAINED_TAIL_ROLES = new Set(["user", "assistant", "toolResult"]);

/** Assistant stop reasons pi drops from the rebuilt model context. */
const DROPPED_STOP_REASONS = new Set(["error", "aborted", "deferred"]);

/** Content blocks of a message, whatever shape its role uses. */
function contentBlocks(message: AgentMessage): unknown[] {
  const content: unknown = (message as { content?: unknown }).content;
  return Array.isArray(content) ? content : [];
}

/** Tool-call ids produced by the assistant messages of `messages`. */
function assistantToolCallIds(messages: AgentMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const block of contentBlocks(message)) {
      if (!isRecord(block)) continue;
      const { type, id } = block;
      if (type === "toolCall" && typeof id === "string") ids.add(id);
    }
  }
  return ids;
}

/**
 * Drop tool results whose tool call is not in `messages`. pi removes errored,
 * aborted, and deferred assistant messages from the rebuilt context, taking
 * their tool calls with them, and a provider rejects a result whose call is
 * missing — so the tail cannot keep a result the window no longer explains.
 */
export function pruneOrphanToolResults(messages: AgentMessage[]): AgentMessage[] {
  const owned = assistantToolCallIds(messages);
  return messages.filter(
    (message) =>
      message.role !== "toolResult" ||
      (typeof message.toolCallId === "string" && owned.has(message.toolCallId)),
  );
}

/** pi keeps an assistant message only when its stop reason is replayable. */
function isReplayableAssistant(message: AgentMessage): boolean {
  if (message.role !== "assistant") return true;
  return !DROPPED_STOP_REASONS.has(
    (message as { stopReason?: string }).stopReason ?? "",
  );
}

/** Whether a persisted value is a message a tail can replay. */
export function isRetainedTailMessage(value: unknown): value is AgentMessage {
  if (!isRecord(value)) return false;
  if (typeof value.role !== "string" || !RETAINED_TAIL_ROLES.has(value.role)) {
    return false;
  }
  if (typeof value.content !== "string" && !Array.isArray(value.content)) {
    return false;
  }
  if (value.role === "toolResult") return typeof value.toolCallId === "string";
  return true;
}

/**
 * Replay a persisted tail. Structural validation is not cosmetic: a record is
 * opaque JSON by the time it comes back from the host, and a malformed entry
 * would reach the provider as a context message.
 */
export function replayRetainedTail(value: unknown): AgentMessage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const messages = value.filter(isRetainedTailMessage).map((message) => {
    const timestamp = (message as { timestamp?: unknown }).timestamp;
    return typeof timestamp === "number" && Number.isFinite(timestamp)
      ? message
      : ({ ...message, timestamp: 0 } as AgentMessage);
  });
  return pruneOrphanToolResults(messages.filter(isReplayableAssistant));
}
