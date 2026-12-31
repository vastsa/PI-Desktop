import {
  AUTOMATIC_BACKGROUND_COMPLETION_ID_PREFIX,
  AUTOMATIC_BACKGROUND_COMPLETION_TOOL_NAME,
  AUTOMATIC_SUBAGENT_COMPLETION_ID_PREFIX,
  AUTOMATIC_SUBAGENT_COMPLETION_TOOL_NAME,
  type UiMessage,
} from "@pi-desktop/shared";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function continuationSource(message: UiMessage): { requestId: string; sourceTurnId: string } | undefined {
  if (message.role !== "tool" || message.parentToolCallId || message.nestedParentToolCallId ||
      !message.turnId || !message.id || message.toolCallId !== message.id || !record(message.toolResult)) return;
  const details = message.toolResult.details;
  if (!record(details)) return;
  const root = typeof details.requestId === "string" ? details.requestId.trim() : undefined;
  const link = (sourceTurnId?: string) => sourceTurnId && sourceTurnId !== message.turnId && root !== message.turnId
    ? { sourceTurnId, requestId: root || sourceTurnId } : undefined;
  if (message.toolName === AUTOMATIC_BACKGROUND_COMPLETION_TOOL_NAME &&
      message.id.startsWith(AUTOMATIC_BACKGROUND_COMPLETION_ID_PREFIX) &&
      details.automaticBackgroundCompletion === true && typeof details.sourceTurnId === "string") {
    return link(details.sourceTurnId.trim());
  }
  if (message.toolName !== AUTOMATIC_SUBAGENT_COMPLETION_TOOL_NAME ||
      !message.id.startsWith(AUTOMATIC_SUBAGENT_COMPLETION_ID_PREFIX) ||
      details.automaticSubagentCompletion !== true) return;
  if (details.delegations === undefined && typeof details.sourceTurnId === "string") return link(details.sourceTurnId.trim());
  if (!Array.isArray(details.delegations)) return;
  const origins = new Set(details.delegations.map(item =>
    record(item) && typeof item.originTurnId === "string" ? item.originTurnId.trim() : undefined));
  if (origins.size === 1) return link(origins.values().next().value);
}

/** A Host-synthesized automatic completion row (`BashOutput`/`TaskReport`, #3102).
 * Producer tool name, call-id prefix with a non-empty suffix, and the matching
 * result marker are required, so a plugin or MCP result that copies the tool
 * name or id prefix alone never matches. The payload key admits both the full
 * producer shape (`delegations` / `job` / `jobs`) and the compact form the
 * host's display preview writes when the content budget runs out (marker plus
 * `sourceTurnId`, the same form `continuationSource` accepts): the renderer
 * reads display-truncated rows, unlike the runtime's lossless history. */
export function isAutomaticCompletionRow(message: UiMessage): boolean {
  if (message.role !== "tool" || !record(message.toolResult)) return false;
  const details = message.toolResult.details;
  if (!record(details)) return false;
  const callId = message.toolCallId ?? "";
  const hasSuffix = (prefix: string) => callId.startsWith(prefix) && callId.length > prefix.length;
  if (message.toolName === AUTOMATIC_BACKGROUND_COMPLETION_TOOL_NAME &&
      hasSuffix(AUTOMATIC_BACKGROUND_COMPLETION_ID_PREFIX) &&
      details.automaticBackgroundCompletion === true &&
      (Array.isArray(details.jobs) || record(details.job) || typeof details.sourceTurnId === "string")) return true;
  return message.toolName === AUTOMATIC_SUBAGENT_COMPLETION_TOOL_NAME &&
    hasSuffix(AUTOMATIC_SUBAGENT_COMPLETION_ID_PREFIX) &&
    details.automaticSubagentCompletion === true &&
    (Array.isArray(details.delegations) || typeof details.sourceTurnId === "string");
}

export function requestPrompt(messages: UiMessage[], answerIndex: number): UiMessage | undefined {
  let target = messages[answerIndex]?.turnId;
  let linked = false;
  for (let index = answerIndex - 1; index >= 0; index--) {
    const row = messages[index];
    if (row.parentToolCallId || row.nestedParentToolCallId) continue;
    const source = row.turnId === target ? continuationSource(row) : undefined;
    if (source) {
      target = source.requestId;
      linked = true;
    } else if (row.turnId === target && isAutomaticCompletionRow(row)) {
      return undefined;
    }
    if (row.role === "user" && (!linked || row.turnId === target) && !row.steering &&
        (row.content.trim() || row.attachments?.length)) return row;
  }
}
