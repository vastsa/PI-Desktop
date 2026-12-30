import type { LanToolApproval, ToolPermissionRequest } from "@pi-desktop/shared";

export const lanSubject = (deviceId: string) => `lan:${deviceId}`;

/** The request a phone card names. Never copy tool arguments. */
export function findLanToolApproval(
  permissions: readonly ToolPermissionRequest[],
  sessionId: string,
  turnId: string,
): LanToolApproval | null {
  for (const request of permissions) {
    if (request.sessionId !== sessionId || request.turnId !== turnId || !request.requestId) continue;
    const { toolName } = request;
    if (toolName === "Bash" || toolName === "Write" || toolName === "Edit") {
      return { requestId: request.requestId, turnId, toolName };
    }
  }
  return null;
}
