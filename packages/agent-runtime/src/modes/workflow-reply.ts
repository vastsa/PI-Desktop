import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import { usageForEvent, type AgentEventEnvelope } from "@pi-desktop/shared";
import { providerReplayForBubble } from "../assistant-provider-replay.js";

/** Keep the tool-call/result chain, never the assistant's reply or signed text. */
export function withoutWorkflowReply<T extends AgentMessage>(message: T): T {
  return message.role === "assistant" ? {
    ...message,
    content: message.content.filter((block) => block.type === "toolCall"),
    hostedSearchCitations: undefined,
  } : message;
}

export function workflowExtensionEvent(event: AgentEvent): AgentEvent {
  switch (event.type) {
    case "message_start":
    case "message_update":
    case "message_end":
      return { ...event, message: withoutWorkflowReply(event.message) };
    case "turn_end":
      return { ...event, message: withoutWorkflowReply(event.message) };
    case "agent_end":
      return { ...event, messages: event.messages.map(withoutWorkflowReply) };
    default:
      return event;
  }
}

/** Public transcript projection. Usage-only responses still count toward budgets. */
export function workflowTranscriptEvent(envelope: AgentEventEnvelope): AgentEventEnvelope["event"] | undefined {
  const { event } = envelope;
  if (event.type === "message_end" && event.precedingAssistant) {
    const { precedingAssistant: _hidden, ...rest } = event;
    return rest;
  }
  if ((event.type !== "message_start" && event.type !== "message_update" && event.type !== "message_end")
    || event.message.role !== "assistant") return event;
  if (event.type !== "message_end") return undefined;

  const { thinking: _thinking, providerReplay, hostedSearch: _search, outputTruncated: _truncated, ...message } = event.message;
  const toolReplay = providerReplayForBubble(providerReplay, false);
  if (message.error || message.status === "aborted" || toolReplay) {
    return { ...event, message: { ...message, content: "", ...(toolReplay ? { providerReplay: toolReplay } : {}) } };
  }
  const usage = usageForEvent(envelope);
  return usage ? { type: "usage", usage } : undefined;
}
