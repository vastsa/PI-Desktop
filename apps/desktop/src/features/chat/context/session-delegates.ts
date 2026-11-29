import type { UiMessage } from "@pi-desktop/shared";
import { delegationChainMaps } from "../../../lib/assistant-turns";
import { delegationIdForMessage } from "../../../lib/subagent-panel";
import { isDelegationStartTool, delegationLifecycleKind } from "../../../lib/tool-display";
import { collectDelegationStatuses, isDelegationActivityItem, subagentOutcome, type SubagentOutcome } from "../../../lib/subagent-topology";
import { delegateTaskDescription } from "../../../lib/subagent-transcript";
import { delegateAgentName, delegateModelId } from "../transcript/model";

export type ContextDelegate = { id: string; agent: string; task: string; model: string; status: SubagentOutcome };
const NO_DELEGATES: readonly ContextDelegate[] = [];

/** Use the same reading window and ids as SubagentTranscriptTab. Resumed
 * calls are a single delegate conversation; lifecycle polls are never rows. */
export function contextDelegates(messages: readonly UiMessage[], running: boolean): readonly ContextDelegate[] {
  const calls = messages.filter(message => message.role === "tool" && isDelegationStartTool(message.toolName));
  if (!calls.length) return NO_DELEGATES;
  const tools = messages.filter(message => message.role === "tool" && (isDelegationStartTool(message.toolName) || delegationLifecycleKind(message.toolName)))
    .map(message => ({ kind: "tool" as const, message }));
  const statuses = collectDelegationStatuses(tools, { turnLive: running });
  const { childOf } = delegationChainMaps(calls);
  const names = new Map<string, string>();
  for (const message of messages) {
    if (message.parentToolCallId && message.agentName) names.set(message.parentToolCallId, message.agentName);
  }
  const result = new Map<string, ContextDelegate>();
  for (const item of tools.filter(isDelegationActivityItem).reverse()) {
    const message = item.message;
    if (!message.toolCallId || childOf.has(message.toolCallId)) continue;
    const id = delegationIdForMessage(message);
    if (!result.has(id)) result.set(id, {
      id, agent: names.get(message.toolCallId) || delegateAgentName(message), status: subagentOutcome(message, statuses),
      task: delegateTaskDescription(message).slice(0, 800), model: delegateModelId(message),
    });
  }
  return [...result.values()];
}
