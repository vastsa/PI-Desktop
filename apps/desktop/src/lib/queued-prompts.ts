import { fileLineLabel, formatFileInsert, type AgentPromptAttachment } from "@pi-desktop/shared";
import { nextChipToken } from "../features/chat/composer/editor";
import type { ComposerDraftSnapshot } from "./composer-smart-stop";

export type QueuedPrompt = {
  id: string;
  sessionId: string;
  content: string;
  draft: ComposerDraftSnapshot;
  createdAt: number;
  /**
   * Set once the row was promoted with Send now. Promoted rows form the head
   * of the queue in ascending priority (click) order; they start next and stay
   * ordered until the Host delivers or cancels them.
   */
  priority?: number;
};

export type QueuedPromptDirection = "up" | "down";

export type QueuedPrompts = Record<string, QueuedPrompt[]>;

export function queuedDraftFromHost(
  content: string,
  attachments: readonly AgentPromptAttachment[],
): ComposerDraftSnapshot {
  const ranges: Array<{ start: number; end: number; token: string }> = [];
  const unplaced: string[] = [];
  const fileReferences = attachments.map(({ lineLabelStart, ...attachment }) => {
    if (attachment.lineRange) {
      const label = fileLineLabel(attachment.path, attachment.lineRange);
      const first = content.indexOf(label);
      // Legacy entries have no position. Never pick an occurrence when the
      // same label might be something the user typed.
      const start = lineLabelStart ?? (first === content.lastIndexOf(label) ? first : -1);
      const end = start + label.length;
      const token = nextChipToken();
      if (Number.isSafeInteger(start) && start >= 0 && content.startsWith(label, start) &&
          !ranges.some((range) => start < range.end && end > range.start)) {
        ranges.push({ start, end, token });
      } else {
        unplaced.push(token);
      }
      return { ...attachment, token };
    }
    const token = formatFileInsert(attachment.path, "file").trim();
    return {
      ...attachment,
      ...(attachment.kind === "file" && content.includes(token) ? { token } : {}),
    };
  });
  let text = content;
  for (const { start, end, token } of ranges.sort((left, right) => right.start - left.start)) {
    text = text.slice(0, start) + token + text.slice(end);
  }
  if (unplaced.length) text = [text, ...unplaced].filter(Boolean).join(" ");
  return { text, fileReferences };
}

function withSessionQueue(
  queues: QueuedPrompts,
  sessionId: string,
  queue: QueuedPrompt[],
): QueuedPrompts {
  const next = { ...queues };
  if (queue.length === 0) delete next[sessionId];
  else next[sessionId] = queue;
  return next;
}

export function enqueueQueuedPrompt(
  queues: QueuedPrompts,
  item: QueuedPrompt,
): QueuedPrompts {
  const queue = queues[item.sessionId] ?? [];
  return withSessionQueue(queues, item.sessionId, [...queue, item]);
}

export function removeQueuedPrompt(
  queues: QueuedPrompts,
  sessionId: string,
  promptId: string,
): QueuedPrompts {
  const queue = queues[sessionId];
  if (!queue) return queues;
  const remaining = queue.filter((item) => item.id !== promptId);
  return remaining.length === queue.length
    ? queues
    : withSessionQueue(queues, sessionId, remaining);
}

/** Optimistic rows the Host has not acknowledged yet. */
export function isPendingQueuedPrompt(item: QueuedPrompt): boolean {
  return item.id.startsWith("pending:");
}

/** A promoted row keeps its delivery order, but may still be canceled. */
export function isPromotedQueuedPrompt(
  item: QueuedPrompt,
): item is QueuedPrompt & { priority: number } {
  return item.priority !== undefined;
}

/**
 * The row Send now can still move: not awaiting Host admission, not already
 * promoted. The queue mirrors delivery order, so this is the row that would
 * start next anyway.
 */
export function nextSendableQueuedPrompt(
  queue: readonly QueuedPrompt[],
): QueuedPrompt | undefined {
  return queue.find(
    (item) => !isPendingQueuedPrompt(item) && !isPromotedQueuedPrompt(item),
  );
}

/**
 * Send now: promote one row behind the already promoted block. Click order is
 * priority order, and only the promoted block is ordered by priority.
 */
export function promoteQueuedPrompt(
  queues: QueuedPrompts,
  sessionId: string,
  promptId: string,
): QueuedPrompts {
  const queue = queues[sessionId];
  if (!queue) return queues;
  const item = queue.find((candidate) => candidate.id === promptId);
  if (!item || isPromotedQueuedPrompt(item)) return queues;
  const remaining = queue.filter((candidate) => candidate.id !== promptId);
  const promoted = remaining.filter(isPromotedQueuedPrompt);
  const waiting = remaining.filter((candidate) => !isPromotedQueuedPrompt(candidate));
  const highest = promoted.reduce(
    (max, candidate) => Math.max(max, candidate.priority),
    -1,
  );
  return withSessionQueue(queues, sessionId, [
    ...promoted,
    { ...item, priority: highest + 1 },
    ...waiting,
  ]);
}

/**
 * Move one waiting row past its adjacent waiting neighbour. Promoted rows are
 * locked, so the promoted block boundary is a no-op.
 */
export function reorderQueuedPrompt(
  queues: QueuedPrompts,
  sessionId: string,
  promptId: string,
  direction: QueuedPromptDirection,
): QueuedPrompts {
  const queue = queues[sessionId];
  if (!queue) return queues;
  const index = queue.findIndex((item) => item.id === promptId);
  const item = queue[index];
  if (!item || isPromotedQueuedPrompt(item)) return queues;
  const targetIndex = direction === "up" ? index - 1 : index + 1;
  const target = queue[targetIndex];
  if (!target || isPromotedQueuedPrompt(target)) return queues;
  const next = [...queue];
  next[index] = target;
  next[targetIndex] = item;
  return withSessionQueue(queues, sessionId, next);
}

export function queuedPromptForSession(
  queues: QueuedPrompts,
  sessionId: string,
  promptId: string,
): QueuedPrompt | undefined {
  return queues[sessionId]?.find((item) => item.id === promptId);
}
