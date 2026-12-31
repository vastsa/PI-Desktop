import { summarizeMessageUsage, type MessageUsage, type UiMessage } from "@pi-desktop/shared";
import {
  assistantTurnModelMessages,
  type AssistantActivityItem,
  type AssistantTurnEntry,
  type AssistantTurnPart,
} from "./assistant-turns";
import { projectAssistantCommentary } from "./assistant-commentary";
import { isAutomaticCompletionRow } from "./continuation-source";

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
  usage?: MessageUsage;
  legacyUsage?: MessageUsage[];
  responseDurationMs?: number;
  responseOutputTokens?: number;
  responseOutputEstimated: boolean;
  hasError: boolean;
  stopped: boolean;
  streaming: boolean;
  hasContent: boolean;
  process: AssistantTurnPart[];
  responses: Extract<AssistantTurnPart, { kind: "message" }>[];
};

const summaries = new WeakMap<readonly AssistantTurnPart[], AssistantTurnSummary>();
const requestSummaries = new WeakMap<AssistantTurnEntry, AssistantTurnSummary>();

export function getRequestSummary(entry: AssistantTurnEntry): AssistantTurnSummary {
  if (!entry.earlierSegments) return getAssistantTurnSummary(entry);
  const cached = requestSummaries.get(entry);
  if (cached) return cached;
  const segments = [...entry.earlierSegments, entry];
  const summary = getAssistantTurnSummary({
    kind: "assistant-turn", id: entry.id,
    parts: segments.flatMap(segment => segment.parts),
    modelMessages: segments.flatMap(assistantTurnModelMessages),
  });
  requestSummaries.set(entry, summary);
  return summary;
}
const summariesWithModelMessages = new WeakMap<
  readonly AssistantTurnPart[],
  WeakMap<readonly UiMessage[], AssistantTurnSummary>
>();

/**
 * Share content facts between the transcript and composer without joining the
 * reply on a stream tick. A changed turn still scans references/metadata, not
 * old text. Key by the immutable parts (and hidden model-message) snapshot,
 * not a mutable "latest turn", so deferred and retained panes can safely
 * request older snapshots.
 */
export function getAssistantTurnSummary(entry: AssistantTurnEntry): AssistantTurnSummary {
  const cached = entry.modelMessages
    ? summariesWithModelMessages.get(entry.parts)?.get(entry.modelMessages)
    : summaries.get(entry.parts);
  if (cached) return cached;
  const result: AssistantTurnSummary = {
    messages: [], tools: [], activityItems: [], toolItems: [], generatedImages: [],
    responseOutputEstimated: false, hasError: false, stopped: false, streaming: false,
    hasContent: false, process: [], responses: [],
  };
  // Usage and timing belong to every non-nested assistant reply the turn
  // issued, not only the ones that render a message part: a provider ends the
  // reply before each tool call, so the reasoning-only steps live in activity
  // items. `assistantTurnModelMessages` is the single rule for that set;
  // reading only `result.messages` dropped their model calls from the totals.
  const durations = new Map<string, number>();
  const rollups: { keys: string[]; duration: number }[] = [];
  const timedOutput = new Set<string>();
  const estimates = new Map<string, number>();
  const noteDuration = (key: string, duration?: number) => {
    if (duration && Number.isFinite(duration) && duration > 0) durations.set(key, Math.max(durations.get(key) ?? 0, duration));
  };
  let finalTurnId: string | undefined;
  const noteAssistantMetrics = (message: UiMessage) => {
    // Activity items carry the same per-message state as message parts: a
    // reasoning-only reply can be streaming or errored on its own.
    if (message.turnId !== finalTurnId) {
      result.hasError = false;
      result.stopped = false;
      finalTurnId = message.turnId;
    }
    result.hasError ||= Boolean(message.error) && message.status !== "aborted";
    result.stopped ||= message.status === "aborted";
    result.streaming ||= message.status === "streaming";
    if (message.usage) result.latestUsageMessage = message;
    if (message.modelId || message.usage || message.responseDurationMs || message.responseOutputTokens) {
      result.metaMessage = message;
    }
    // Settled replies only, like the usage aggregate: a streaming row's
    // partial timing or output must not open a second accounting basis.
    if (message.status !== "streaming") {
      const usage = message.usage;
      const records = usage?.operations;
      if (records?.length) {
        if (records.length > 1 && message.responseDurationMs && message.responseDurationMs > 0 && Number.isFinite(message.responseDurationMs)) {
          const keys = records.map(record => `operation:${record.operationId}`);
          if (new Set(keys).size === keys.length) rollups.push({ keys, duration: message.responseDurationMs });
        }
        for (const record of records) {
          if (record.outputTokens > 0) timedOutput.add(`operation:${record.operationId}`);
          noteDuration(`operation:${record.operationId}`, record.modelCall?.durationMs ?? (records.length === 1 ? message.responseDurationMs : undefined));
          if (record.outputTokens > 0) estimates.delete(`operation:${record.operationId}`);
        }
        return;
      }
      if (usage && !usage.operationId) (result.legacyUsage ??= []).push(usage);
      const key = usage?.operationId ? `operation:${usage.operationId}` : `row:${message.id}`;
      if (usage?.outputTokens || message.responseOutputTokens) timedOutput.add(key);
      noteDuration(key, usage?.modelCall?.durationMs ?? message.responseDurationMs);
      const estimate = message.responseOutputTokens;
      if (usage?.outputTokens) estimates.delete(key);
      else if (estimate && Number.isFinite(estimate) && estimate > 0) {
        estimates.set(key, estimate);
      }
    }
  };
  // The turn's answers are its final content-bearing reply plus any earlier
  // reply the turn reopened with nothing but Host-synthesized automatic
  // completions: an automatic TaskReport can arrive after the model already
  // answered, and that reply is still the turn's answer, not process
  // narration (#3225). A reply followed by tool calls the model requested
  // stays in the process, and so does plain narration with no completion in
  // between. Scanning backwards, the flags describe the span between a reply
  // and the next one (or the end of the turn). Tool work recorded after an
  // automatic completion belongs to the continuation that report reopened, so
  // crossing one clears the model-work flag: only work between the reply and
  // the report demotes the reply to narration.
  const answerParts = new Set<Extract<AssistantTurnPart, { kind: "message" }>>();
  let modelWork = false;
  let automatic = false;
  let lastReply = true;
  for (let index = entry.parts.length - 1; index >= 0; index -= 1) {
    const part = entry.parts[index];
    if (part.kind === "activity") {
      for (let itemIndex = part.items.length - 1; itemIndex >= 0; itemIndex -= 1) {
        const item = part.items[itemIndex];
        if (item.kind !== "tool") continue;
        if (isAutomaticCompletionRow(item.message)) {
          automatic = true;
          modelWork = false;
        } else {
          modelWork = true;
        }
      }
      continue;
    }
    const message = part.message;
    if (messageContentFacts(message).hasContent) {
      if (!modelWork && (automatic || lastReply)) answerParts.add(part);
      modelWork = false;
      automatic = false;
      lastReply = false;
    }
  }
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
      if (answerParts.has(part) || message.error) result.responses.push(reply);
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
  let output = result.usage?.outputTokens ?? 0;
  for (const record of result.usage?.operations ?? []) if (record.outputTokens > 0) estimates.delete(`operation:${record.operationId}`);
  const covered = new Set<string>();
  let totalMs = 0;
  const candidates = rollups.map(({ keys, duration }) => ({
    keys, duration, missing: keys.filter(key => !durations.has(key)).length, id: JSON.stringify(keys.slice().sort()),
  })).sort((left, right) => right.missing - left.missing || left.keys.length - right.keys.length ||
    left.id.localeCompare(right.id) || right.duration - left.duration);
  for (const { keys, duration, missing } of candidates) {
    if (!missing || keys.some(key => covered.has(key))) continue;
    if (keys.reduce((sum, key) => sum + (durations.get(key) ?? 0), 0) > duration) continue;
    for (const key of keys) covered.add(key);
    totalMs += duration;
  }
  for (const [key, duration] of durations) if (!covered.has(key)) totalMs += duration;
  if (totalMs > 0 && [...timedOutput].every(key => durations.has(key) || covered.has(key))) result.responseDurationMs = totalMs;
  for (const estimate of estimates.values()) output += estimate;
  result.responseOutputEstimated = estimates.size > 0;
  if (Number.isFinite(output) && output > 0) result.responseOutputTokens = output;
  if (entry.modelMessages) {
    let byModelMessages = summariesWithModelMessages.get(entry.parts);
    if (!byModelMessages) {
      byModelMessages = new WeakMap();
      summariesWithModelMessages.set(entry.parts, byModelMessages);
    }
    byModelMessages.set(entry.modelMessages, result);
  } else {
    summaries.set(entry.parts, result);
  }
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
