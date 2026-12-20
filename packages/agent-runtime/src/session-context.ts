import { readSystemMessage } from "./system-transcript-journal.js";
import { recoverMalformedToolCalls } from "./tool-call-recovery.js";
/**
 * Project pi session entries into the model context.
 *
 * The runtime owns this synchronous projection because its transcript includes
 * desktop-only entries and persisted host checkpoints. It keeps the
 * `{ messages }` shape consumed by the agent loop.
 *
 * Context starts at the latest compaction (D203). Summary-first order keeps
 * recovery notices ahead of the messages they describe and retained reasoning
 * between the summary and the user tail (#296). A successful active-turn
 * checkpoint without reasoning to replay can follow its retained request so
 * the model resumes from the checkpoint.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { checkpointFallback } from "@pi-desktop/shared";
import { CODEX_USER_TAIL_SHAPE } from "./compaction-tail.js";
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

type CompactionSummary = ReturnType<typeof createCompactionSummaryMessage>;
type CheckpointProjection = {
  entry: Extract<Entry, { type: "compaction" }>;
  retained: ReturnType<typeof retainedReasoningFromDetails>;
  reasoning: AgentMessage[];
  identity?: ReasoningReplayIdentity;
  retainedUser?: AgentMessage;
  resume: boolean;
};
const checkpointProjections = new WeakMap<AgentMessage, CheckpointProjection>();

function projectCheckpoint(
  entry: CheckpointProjection["entry"], retained: CheckpointProjection["retained"],
  retainedUser: AgentMessage | undefined, identity?: ReasoningReplayIdentity,
): { summary: CompactionSummary; reasoning: AgentMessage[]; resume: boolean } {
  const reasoning = identity?.requiresCompletionsReasoningReplay === false
    ? [] : retainedReasoningToMessages(retained, entry.timestamp, identity);
  const details = entry.details;
  const codexActive = details && typeof details === "object" && "retainedTailShape" in details &&
    details.retainedTailShape === CODEX_USER_TAIL_SHAPE && "retainedTailMode" in details &&
    details.retainedTailMode === "active_turn" && checkpointFallback(details) === undefined && entry.summary.trim().length > 0;
  const resume = (retainedUser !== undefined || Boolean(codexActive)) && reasoning.length === 0;
  const summary = createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp, resume);
  checkpointProjections.set(summary, { entry, retained, reasoning, identity, retainedUser, resume });
  return { summary, reasoning, resume };
}

/** Keep the loop's delivered steering and recovery edits while updating generated checkpoint rows. */
export function reprojectCheckpointContext(identity: ReasoningReplayIdentity) {
  const replacements = new WeakMap<AgentMessage, ReturnType<typeof projectCheckpoint>>();
  return (messages: AgentMessage[]): AgentMessage[] => {
    const skip = new Set<AgentMessage>();
    const before = new Map<AgentMessage, AgentMessage[]>();
    const after = new Map<AgentMessage, AgentMessage[]>();
    for (const anchor of messages) {
      const previous = checkpointProjections.get(anchor);
      if (!previous?.retained.length) continue;
      const from = previous.identity;
      if (from?.api === identity.api && from.provider === identity.provider && from.model === identity.model &&
          from.requiresCompletionsReasoningReplay === identity.requiresCompletionsReasoningReplay) continue;
      const user = previous.retainedUser && messages.includes(previous.retainedUser) ? previous.retainedUser : undefined;
      const cached = user === previous.retainedUser ? replacements.get(anchor) : undefined;
      const next = cached ?? projectCheckpoint(previous.entry, previous.retained, user, identity);
      if (user === previous.retainedUser && !cached) replacements.set(anchor, next);
      skip.add(anchor);
      for (const replay of previous.reasoning) skip.add(replay);
      const generated = [next.summary, ...next.reasoning];
      if (user && previous.resume && !next.resume) before.set(user, generated);
      else if (user && !previous.resume && next.resume) after.set(user, generated);
      else before.set(anchor, generated);
    }
    if (!skip.size) return messages;
    return messages.flatMap(message => [
      ...(before.get(message) ?? []), ...(skip.has(message) ? [] : [message]), ...(after.get(message) ?? []),
    ]);
  };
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
      const system = details && typeof details === "object" && "systemMessageJson" in details
        ? [readSystemMessage(details.systemMessageJson)] : [];

      const tail = entry.retainedTail.filter((message) => isContextMessage(message) &&
        !(message.role === "system" && system.length > 0));
      const codex = details && typeof details === "object" && "retainedTailShape" in details &&
        details.retainedTailShape === CODEX_USER_TAIL_SHAPE && checkpointFallback(details) === undefined;
      const retainedUser = details && typeof details === "object" &&
        "retainedTailMode" in details && details.retainedTailMode === "active_turn" &&
        checkpointFallback(details) === undefined && entry.summary.trim().length > 0 &&
        !codex && tail.length === 1 && tail[0]?.role === "user" ? tail[0] : undefined;
      const { summary, reasoning, resume } = projectCheckpoint(
        entry, retainedReasoningFromDetails(details), retainedUser, identity,
      );
      if (codex) return [...system, ...tail, summary, ...reasoning];
      return resume
        ? [...system, ...tail, summary]
        : [...system, summary, ...reasoning, ...tail];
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
