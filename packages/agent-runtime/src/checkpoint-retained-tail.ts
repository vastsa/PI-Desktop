import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isRecord } from "./agent-messages.js";
import { CODEX_USER_TAIL_SHAPE, COMPACTION_RETAINED_TAIL_SHAPE, replayRetainedTail } from "./compaction-tail.js";
type CompactionRetentionMode = "active_turn" | "completed_turn";

function compactionRetentionMode(details: unknown): CompactionRetentionMode {
  // Checkpoints written before the task-boundary fix did not record whether
  // their retained users belonged to an in-progress turn. Treat those
  // records as active, but still reduce them to one latest user message so a
  // restart cannot restore a sequence of executable-looking old requests.
  return isRecord(details) && details.retainedTailMode === "completed_turn"
    ? "completed_turn"
    : "active_turn";
}

export function retainedTailForContext(
  value: unknown,
  details?: unknown,
): AgentMessage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (isRecord(details) && details.retainedTailShape === CODEX_USER_TAIL_SHAPE) {
    return value.flatMap((message): AgentMessage[] => isRecord(message) && message.role === "user" &&
      typeof message.content === "string" && typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
      ? [{ role: "user", content: message.content, timestamp: message.timestamp }] : []);
  }
  if (
    isRecord(details) &&
    details.retainedTailShape === COMPACTION_RETAINED_TAIL_SHAPE
  ) {
    return replayRetainedTail(value) ?? [];
  }
  const messages = value
    .filter(isRecord)
    .filter((message) => message.role === "user") as unknown as AgentMessage[];
  if (compactionRetentionMode(details) === "completed_turn") return [];
  const latestUser = messages.at(-1);
  return latestUser ? [latestUser] : [];
}
