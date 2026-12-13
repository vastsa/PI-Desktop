import type { UiMessage } from "@pi-desktop/shared";

/**
 * Rows the session context reads: tool rows (Review, git and delegate facts)
 * and a delegate's own rows (its agent, model and usage). The main reply,
 * prompts and system rows never change what the context shows.
 */
function readsContext(message: UiMessage): boolean {
  return message.role === "tool" || Boolean(message.parentToolCallId);
}

/**
 * A delegate's reply streams its text every frame, but the context reads only
 * its owner, agent, model and final usage (`contextDelegates`). Any other change
 * to a context row, including a tool's streamed partial result, is a change.
 */
function sameContextRow(previous: UiMessage, next: UiMessage): boolean {
  return previous === next || (
    previous.id === next.id &&
    previous.role === "assistant" && next.role === "assistant" &&
    previous.parentToolCallId === next.parentToolCallId &&
    previous.agentName === next.agentName &&
    previous.modelId === next.modelId &&
    previous.usage === next.usage
  );
}

/** Whether two transcripts hold the same context rows in the same order. */
export function sameContextRows(previous: readonly UiMessage[], next: readonly UiMessage[]): boolean {
  let left = 0;
  let right = 0;
  for (;;) {
    while (left < previous.length && !readsContext(previous[left])) left++;
    while (right < next.length && !readsContext(next[right])) right++;
    if (left === previous.length || right === next.length) {
      return left === previous.length && right === next.length;
    }
    if (!sameContextRow(previous[left], next[right])) return false;
    left++;
    right++;
  }
}

/**
 * A store selector that keeps the previously selected transcript while only
 * rows outside the context changed. A streaming reply then costs the context
 * one pointer scan per frame instead of a render and its full rescans.
 */
export function stableContextRows<S>(
  select: (state: S) => readonly UiMessage[],
): (state: S) => readonly UiMessage[] {
  let previous: readonly UiMessage[] | undefined;
  return (state) => {
    const next = select(state);
    if (previous !== undefined && previous !== next && sameContextRows(previous, next)) return previous;
    previous = next;
    return next;
  };
}
