import type { UiMessage } from "@pi-desktop/shared";
import { getToolSummaryValue } from "./tool-display";

export function sameScriptCalls(previous?: readonly UiMessage[], next?: readonly UiMessage[]): boolean {
  return previous === next || Boolean(previous && next && previous.length === next.length &&
    previous.every((row, index) => row === next[index]));
}

export function scriptActivity(messages: readonly UiMessage[]) {
  const parents = new Map<string, UiMessage | null>();
  const children = new Map<UiMessage, UiMessage[]>();
  const attached = new Set<UiMessage>();
  const pending: [UiMessage, string][] = [];
  let boundary = 0;
  for (const message of messages) {
    if (message.role === "user" && !message.steering) boundary++;
    if (message.role !== "tool" || message.parentToolCallId) continue;
    if (!message.nestedParentToolCallId && (message.toolName !== "codemode" || !message.toolCallId)) continue;
    const key = JSON.stringify([message.turnId ?? boundary, message.nestedParentToolCallId ?? message.toolCallId]);
    if (message.nestedParentToolCallId) {
      pending.push([message, key]);
      continue;
    }
    parents.set(key, parents.has(key) ? null : message);
  }
  for (const [message, key] of pending) {
    const parent = parents.get(key);
    if (!parent) continue;
    const calls = children.get(parent) ?? [];
    calls.push(message);
    children.set(parent, calls);
    attached.add(message);
  }
  return { children, attached };
}

export function scriptCallStatus(call: UiMessage) {
  const result = call.toolResult;
  if (call.toolStatus === "error" && result && typeof result === "object" && "details" in result) {
    const details = result.details;
    if (details && typeof details === "object") {
      if ("denied" in details && details.denied === true) return "denied";
      if ("errorKind" in details && details.errorKind === "aborted") return "stopped";
    }
  }
  return call.toolStatus;
}

export function scriptSummary(calls: readonly UiMessage[], running: boolean) {
  const files = new Set<string>();
  let failed = 0;
  let denied = 0;
  let uncertain = false;
  for (const call of calls) {
    const status = scriptCallStatus(call);
    if (status === "error") failed++;
    if (status === "denied") denied++;
    if (status === "stopped" || ((!status || status === "running") && !running)) uncertain = true;
    const write = call.toolName === "Write" || call.toolName === "Edit";
    if (status === "success" && write) {
      const path = getToolSummaryValue(call.toolName, call.toolArgs);
      if (path) files.add(path);
    }
  }
  return { files: files.size, failed, denied, uncertain };
}
