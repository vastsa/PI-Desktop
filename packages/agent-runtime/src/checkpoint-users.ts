import type { UserMessage } from "@earendil-works/pi-ai";
import { CHECKPOINT_TRUNCATION_MARKER } from "./compaction-tail.js";
import { estimateOutputCapInputTokens, truncateTextWithinOutputCap } from "./output-cap.js";
import { ESTIMATED_TEXT_CHARS_PER_TOKEN, estimateTokens } from "./pi-runtime-estimates.js";

export function userMessageTextForCheckpoint(message: UserMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((block) =>
      block.type === "text"
        ? block.text
        : `[${block.type} content omitted from checkpoint]`,
    )
    .join("\n");
}

function truncateUserMessageForCheckpoint(
  message: UserMessage,
  tokenBudget: number,
): UserMessage {
  const text = userMessageTextForCheckpoint(message);
  const ceiling = Math.max(
    1,
    Math.floor(tokenBudget * ESTIMATED_TEXT_CHARS_PER_TOKEN),
  );
  return {
    ...message,
    content: truncateTextWithinOutputCap(
      text,
      tokenBudget,
      CHECKPOINT_TRUNCATION_MARKER,
      ceiling,
    ),
  };
}

export function selectRetainedUserMessages(
  candidates: UserMessage[],
  maxTokens: number,
): UserMessage[] {
  const selected: UserMessage[] = [];
  let remaining = Math.max(0, maxTokens);
  for (let index = candidates.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const message = candidates[index];
    const tokens = retainedUserMessageTokens(message);
    if (tokens <= remaining) {
      selected.push(message);
      remaining -= tokens;
      continue;
    }
    selected.push(truncateUserMessageForCheckpoint(message, remaining));
    break;
  }
  return selected.reverse();
}

function retainedUserMessageTokens(message: UserMessage): number {
  return Math.max(
    estimateTokens(message),
    estimateOutputCapInputTokens({ messages: [{ role: "user", content: message.content }] }),
  );
}

/** Tokens a retained user-message tail costs, measured as selection does. */
export function retainedUserTailTokens(tail: UserMessage[]): number {
  return tail.reduce((total, message) => total + retainedUserMessageTokens(message), 0);
}

/**
 * A retained tail cut to `maxTokens` without touching its newest message, the
 * request being worked on (issue #3099). Older messages fill what remains,
 * newest first, the last one truncated to fit.
 */
export function shrinkRetainedUserTail(tail: UserMessage[], maxTokens: number): UserMessage[] {
  const newest = tail.at(-1);
  if (!newest) return [];
  const older = selectRetainedUserMessages(
    tail.slice(0, -1),
    Math.max(0, maxTokens - retainedUserMessageTokens(newest)),
  );
  return [...older, newest];
}
