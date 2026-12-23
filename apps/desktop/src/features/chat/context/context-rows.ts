import type { UiMessage } from "@pi-desktop/shared";
import { delegationLifecycleKind, isDelegationStartTool } from "../../../lib/tool-display";

const FILE_OR_SHELL_TOOLS = new Set(["Write", "Edit", "Bash"]);

function isTrackedTool(name: string | undefined): boolean {
  return Boolean(
    name &&
    (FILE_OR_SHELL_TOOLS.has(name) || isDelegationStartTool(name) || delegationLifecycleKind(name)),
  );
}

/**
 * Rows the session context reads: Write/Edit/Bash tool rows (Review & git),
 * delegation start/lifecycle tool rows, and a delegate's own assistant/agent
 * rows (its agent, model and usage). Main replies, prompts, system rows,
 * unrelated tools (Read/Grep/Glob/MCP) and delegate thinking frames never
 * change what the context shows.
 */
function readsContext(message: UiMessage): boolean {
  if (message.role === "tool") return isTrackedTool(message.toolName);
  if (message.parentToolCallId) return message.role === "assistant" || Boolean(message.agentName);
  return false;
}

/**
 * A delegate's reply streams its text every frame, and a running Write/Edit/Bash
 * tool streams partial tool_update chunks every frame, but the context only
 * reads settled Write/Edit/Bash tools and a delegate's owner/agent/model/usage.
 */
function sameContextRow(previous: UiMessage, next: UiMessage): boolean {
  if (previous === next) return true;
  if (previous.id !== next.id || previous.role !== next.role) return false;
  if (previous.role === "assistant") {
    return (
      previous.parentToolCallId === next.parentToolCallId &&
      previous.agentName === next.agentName &&
      previous.modelId === next.modelId &&
      previous.usage === next.usage
    );
  }
  if (previous.role === "tool") {
    if (previous.toolName !== next.toolName) return false;
    if (previous.toolName && FILE_OR_SHELL_TOOLS.has(previous.toolName)) {
      // Running Write/Edit/Bash tools are ignored by reviewRevision/shellRevision
      // until they settle; ignore streaming stdout/stderr tool_update frames.
      if (previous.toolStatus === "running" && next.toolStatus === "running") return true;
      if (previous.toolName === "Bash") {
        return previous.toolStatus === next.toolStatus && previous.isError === next.isError;
      }
      return (
        previous.toolStatus === next.toolStatus &&
        previous.isError === next.isError &&
        previous.toolResult === next.toolResult
      );
    }
    return false;
  }
  return previous.parentToolCallId === next.parentToolCallId && previous.agentName === next.agentName;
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
 * rows outside the context changed. A streaming reply or Bash stdout stream
 * then costs the context one lightweight pointer scan instead of a render.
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
