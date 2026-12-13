import type { UiMessage } from "@pi-desktop/shared";
import { toolResultPayload } from "./tool-presentation";

/** The delegation id the Task result recorded, if the runtime returned one. */
export function recordedDelegationId(message: UiMessage): string | undefined {
  const payload = toolResultPayload(message);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const delegationId = (payload as { delegationId?: unknown }).delegationId;
  return typeof delegationId === "string" && delegationId ? delegationId : undefined;
}

/**
 * The stable delegation id a transcript row is keyed by: the Task result's
 * `delegationId` when the runtime recorded one, else the call's own identity.
 * Shared by the delegation topology and the subagent transcript tab.
 */
export function delegationIdForMessage(message: UiMessage): string {
  return recordedDelegationId(message) || message.toolCallId || message.id;
}
