import { ErrorCodes, type AgentPromptRequest, type SessionMessageOrigin } from "@pi-desktop/shared";

export type SessionMessageInput = { content: string; origin: SessionMessageOrigin };
export type TurnClaim = { turnId?: string; permissionCeiling?: unknown; sessionMessage?: SessionMessageInput };
type SessionMessagePromptRequest = Pick<AgentPromptRequest,
  "sessionMessageId" | "attachments" | "messageId" | "truncateBefore" | "truncateFromMessageId" | "startGoal" | "voiceOrigin"
> & { userMessageId?: string };

/** Reject combinations that would edit a ledger message or attach human authority to it. */
export function sessionMessageIdForPrompt(request: SessionMessagePromptRequest): string | undefined {
  if (request.sessionMessageId === undefined) return undefined;
  const id = typeof request.sessionMessageId === "string" ? request.sessionMessageId.trim() : "";
  if (!id || request.attachments !== undefined || request.messageId !== undefined || request.truncateBefore !== undefined ||
      request.truncateFromMessageId !== undefined || request.startGoal || request.voiceOrigin !== undefined || request.userMessageId !== undefined) {
    throw Object.assign(new Error("Session collaboration requires an unmodified ledger delivery"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  return id;
}

/** Only the trusted session.beginTurn response can supply text or provenance.
 * A queued preview can change right up to claim; never reuse it as a prompt. */
export function resolveSessionMessageInput(sessionId: string, dispatchId: string | undefined, claim: TurnClaim): SessionMessageInput | undefined {
  if (!dispatchId) return undefined;
  const message = claim.sessionMessage;
  if (!message || typeof message.content !== "string" || !message.origin?.messageId || message.origin.targetSessionId !== sessionId ||
      !["task", "message", "completion"].includes(message.origin.kind) ||
      (message.origin.kind !== "completion" && message.origin.messageId !== dispatchId)) {
    throw Object.assign(new Error("The Host did not provide the claimed session delivery"), { errorCode: ErrorCodes.CONFLICT });
  }
  return message;
}
