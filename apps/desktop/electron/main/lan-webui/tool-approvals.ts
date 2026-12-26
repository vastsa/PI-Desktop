import type { LanToolApproval, ToolPermissionRequest } from "@pi-desktop/shared";
import { LanError } from "./ports";

export const lanSubject = (deviceId: string) => `lan:${deviceId}`;

/** The same allowlist and binding apply to display and resolution. Never copy tool arguments. */
export function findLanToolApproval(
  permissions: readonly ToolPermissionRequest[],
  sessionId: string,
  turnId: string,
  requestId?: string,
): LanToolApproval | null {
  for (const request of permissions) {
    if (request.sessionId !== sessionId || request.turnId !== turnId || !request.requestId ||
      (requestId !== undefined && request.requestId !== requestId)) continue;
    const { toolName } = request;
    if (toolName === "Bash" || toolName === "Write" || toolName === "Edit") {
      return { requestId: request.requestId, turnId, toolName };
    }
  }
  return null;
}

export function parseLanToolDecision(requestId: string, body: Record<string, unknown>) {
  const validId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  const { decision, turnId } = body;
  if (Object.keys(body).length !== 2 || !validId(requestId) || !validId(turnId) ||
    (decision !== "allow-once" && decision !== "deny")) throw new LanError(400, "INVALID_ARGUMENT");
  return { decision, turnId };
}
