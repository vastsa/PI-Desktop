import { summarizeMessageUsage, type MessageUsage, type UiMessage } from "@pi-desktop/shared";
import {
  assistantTurnModelMessages,
  type AssistantActivityItem,
  type AssistantTurnEntry,
  type AssistantTurnPart,
} from "./assistant-turns";
import { projectAssistantCommentary } from "./assistant-commentary";

const contentFacts = new WeakMap<UiMessage, { trimmedContent: string; hasContent: boolean }>();

/** Renderer snapshots are immutable; a same-id replacement is a new cache key. */
export function messageContentFacts(message: UiMessage) {
  let facts = contentFacts.get(message);
  if (!facts) {
    const trimmedContent = (message.content || "").trim();
    facts = { trimmedContent, hasContent: Boolean(trimmedContent) };
    contentFacts.set(message, facts);
  }
  return facts;
}

export type AssistantTurnSummary = {
  messages: UiMessage[];
  tools: UiMessage[];
  activityItems: AssistantActivityItem[];
  toolItems: Extract<AssistantActivityItem, { kind: "tool" }>[];
  generatedImages: UiMessage[];
  actionMessage?: UiMessage;
  metaMessage?: UiMessage;
  latestUsageMessage?: UiMessage;
  /** Newest message carrying a model id, carriers included: the model badge
   *  must not disappear when a later hidden reply has usage but no model id. */
  modelMessage?: UiMessage;
  usage?: MessageUsage;
  responseDurationMs?: number;
  responseOutputTokens?: number;
  responseOutputEstimated: boolean;
  hasError: boolean;
  streaming: boolean;
  hasContent: boolean;
  process: AssistantTurnPart[];
  responses: Extract<AssistantTurnPart, { kind: "message" }>[];
};

const summaries = new WeakMap<readonly AssistantTurnPart[], AssistantTurnSummary>();

/**
 * Share content facts between the transcript and composer without joining the
 * reply on a stream tick. A changed turn still scans references/metadata, not
 * old text. Key by the immutable parts snapshot, not a mutable "latest turn",
 * so deferred and retained panes can safely request older snapshots.
 */
export function getAssistantTurnSummary(entry: AssistantTurnEntry): AssistantTurnSummary {
  const cached = summaries.get(entry.parts);
  if (cached) return cached;
  const result: AssistantTurnSummary = {
    messages: [], tools: [], activityItems: [], toolItems: [], generatedImages: [],
    responseOutputEstimated: false, hasError: false, streaming: false,
    hasContent: false, process: [], responses: [],
  };
  // Usage and timing belong to every non-nested assistant reply the turn
  // issued, not only the ones that render a message part: a provider ends the
  // reply before each tool call, so the reasoning-only steps live in activity
  // items. `assistantTurnModelMessages` is the single rule for that set;
  // reading only `result.messages` dropped their model calls from the totals.
  const noteAssistantMetrics = (message: UiMessage) => {
    // Activity items carry the same per-message state as message parts: a
    // reasoning-only reply can be streaming or errored on its own.
    result.hasError ||= Boolean(message.error);
    result.streaming ||= message.status === "streaming";
    if (message.modelId || message.usage || message.responseDurationMs || message.responseOutputTokens) {
      result.metaMessage = message;
    }
    if (message.modelId) result.modelMessage = message;
    // Settled replies only, like the usage aggregate: a streaming row's
    // partial timing or output must not open a second accounting basis.
    if (message.status !== "streaming") {
      const duration = message.responseDurationMs;
      if (typeof duration === "number" && Number.isFinite(duration) && duration > 0) {
        result.responseDurationMs = (result.responseDurationMs ?? 0) + duration;
      }
      const output = message.usage?.outputTokens ?? message.responseOutputTokens;
      if (typeof output === "number" && Number.isFinite(output) && output > 0) {
        result.responseOutputTokens = (result.responseOutputTokens ?? 0) + output;
      }
      result.responseOutputEstimated ||= (!message.usage || message.usage.outputTokens <= 0) &&
        typeof message.responseOutputTokens === "number" && message.responseOutputTokens > 0;
    }
    if (message.usage) result.latestUsageMessage = message;
  };
  // A trailing metrics carrier is not a reply row: the answer is the last
  // visible part, and the loop below skips carriers entirely.
  let lastIndex = entry.parts.length - 1;
  while (lastIndex >= 0 && entry.parts[lastIndex].kind === "metrics") lastIndex -= 1;
  const last = lastIndex >= 0 ? entry.parts[lastIndex] : undefined;
  const answer = last?.kind === "message" && messageContentFacts(last.message).hasContent ? last : undefined;
  for (const part of entry.parts) {
    if (part.kind === "activity") {
      result.process.push(part);
      for (const item of part.items) {
        result.activityItems.push(item);
        if (item.kind !== "tool") continue;
        result.toolItems.push(item);
        result.tools.push(item.message);
        for (const nested of item.nested ?? []) {
          result.tools.push(nested);
          if (nested.toolName === "GenerateImages") result.generatedImages.push(nested);
        }
        if (item.message.toolName === "GenerateImages") result.generatedImages.push(item.message);
      }
      continue;
    }
    if (part.kind === "metrics") continue;
    const message = part.message;
    result.messages.push(message);
    const projection = projectAssistantCommentary(message);
    if (projection) {
      for (const progress of projection.progress) result.process.push(progress);
    }
    const reply = projection?.reply ?? part;
    const hasReply = messageContentFacts(reply.message).hasContent;
    // Only the marked prose moves. A notice/error still belongs to its row,
    // and usage and timing below count the source message, not display parts.
    if (!projection || hasReply || message.error || message.outputTruncated) {
      if (part === answer || message.error) result.responses.push(reply);
      else result.process.push(reply);
    }
    if (hasReply) {
      result.actionMessage = reply.message;
      result.hasContent = true;
    }
  }
  const modelMessages = assistantTurnModelMessages(entry);
  for (const message of modelMessages) noteAssistantMetrics(message);
  result.usage = summarizeMessageUsage(modelMessages);
  summaries.set(entry.parts, result);
  return result;
}

/** Do not retain duplicated reply text in the session-wide projection cache. */
export function getAssistantTurnContent(entry: AssistantTurnEntry): string {
  return getAssistantTurnSummary(entry).messages
    .map((message) => messageContentFacts(projectAssistantCommentary(message)?.reply.message ?? message).trimmedContent)
    .filter(Boolean)
    .join("\n\n");
}

/** Preserve a derived input when only unrelated text/thinking items changed. */
export function reuseReferences<T>(previous: readonly T[] | undefined, next: T[]): T[] {
  if (previous === next) return next;
  return previous && previous.length === next.length && previous.every((item, index) => item === next[index])
    ? previous as T[] : next;
}
