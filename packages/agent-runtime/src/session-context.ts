import { checkpointFallback } from "@pi-desktop/shared";
import { readSystemMessage } from "./system-transcript-journal.js";
import { recoverMalformedToolCalls } from "./tool-call-recovery.js";
/**
 * Project pi session entries into the model context.
 *
 * The runtime owns this synchronous projection because its transcript includes
 * desktop-only entries and persisted host checkpoints. It keeps the
 * `{ messages }` shape consumed by the agent loop.
 *
 * Recovery notices and provider-specific reasoning retain their summary-first
 * order. A fresh active-turn summary follows the goal it updates.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  createBranchSummaryMessage,
  createCompactionSummaryMessage,
} from "./pi-runtime-messages.js";
import type { Entry } from "./pi-runtime-types.js";
import {
  retainedReasoningFromDetails,
  retainedReasoningToMessages,
  type ReasoningReplayIdentity,
} from "./reasoning-replay.js";

/**
 * Failed, aborted, and deferred assistants are transcript rows, not context.
 * An assistant with no content blocks is not worth resending either: the
 * runtime never appends one live, a restored transcript drops them, and a
 * provider would reject or silently skip it (D446).
 */
function isContextMessage(message: AgentMessage): boolean {
  return (
    message.role !== "assistant" ||
    (message.stopReason !== "error" &&
      message.stopReason !== "aborted" &&
      message.stopReason !== "deferred" &&
      message.content.length > 0)
  );
}

export function buildContextEntries(pathEntries: readonly Entry[]): Entry[] {
  for (let index = pathEntries.length - 1; index >= 0; index--) {
    const entry = pathEntries[index];
    if (entry?.type === "compaction") {
      return [entry, ...pathEntries.slice(index + 1)];
    }
  }
  return [...pathEntries];
}

export function sessionEntryToContextMessages(
  entry: Entry,
  identity?: ReasoningReplayIdentity,
): AgentMessage[] {
  switch (entry.type) {
    case "message":
      return isContextMessage(entry.message) ? [entry.message] : [];
    case "compaction": {
      const details = entry.details;
      const record = details && typeof details === "object" && !Array.isArray(details) ? details : undefined;
      const system = record && "systemMessageJson" in record
        ? [readSystemMessage(record.systemMessageJson)] : [];
      const reasoning = identity?.requiresCompletionsReasoningReplay === false
        ? [] : retainedReasoningToMessages(retainedReasoningFromDetails(details), entry.timestamp, identity);
      const fallback = checkpointFallback(details);
      const tail = entry.retainedTail
        .filter((message) => isContextMessage(message) && !(message.role === "system" && system.length > 0))
        .map((message): AgentMessage => {
          // Retained replies were measured with the old prefix. Keep stored usage
          // intact, but do not use it as an anchor for this model context.
          if (!fallback || message.role !== "assistant") return message;
          return { ...message, usage: {
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          } };
        });
      const resume = record && "retainedTailMode" in record && record.retainedTailMode === "active_turn" &&
        !fallback && entry.summary.trim().length > 0 &&
        reasoning.length === 0 && tail.length === 1 && tail[0]?.role === "user";
      const summary = createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp, Boolean(resume));
      return resume ? [...system, ...tail, summary] : [...system, summary, ...reasoning, ...tail];
    }
    case "branch_summary":
      return entry.summary
        ? [
            createBranchSummaryMessage(
              entry.summary,
              entry.fromId,
              entry.timestamp,
            ),
          ]
        : [];
    case "custom":
      return [];
  }
}

export function buildSessionContext(
  pathEntries: readonly Entry[],
  identity?: ReasoningReplayIdentity,
): {
  messages: AgentMessage[];
} {
  return {
    messages: recoverMalformedToolCalls(buildContextEntries(pathEntries).flatMap((entry) =>
      sessionEntryToContextMessages(entry, identity),
    )),
  };
}
