import { sessionWorkspaceIdentity } from "@pi-desktop/host-runtime";
import type { SessionSource } from "@pi-desktop/shared";
import type { LiveWorkSessionRecord } from "./live-work-backend-port";

export type WorkAuthorization = { source: SessionSource; workspaceIdentity: string | null };

/** Call-bound operations use that call's grant. Session-only snapshots must
 * not choose between conflicting grants for the same session ID. */
export function createWorkSessionResolver(
  authorizedTargets: ReadonlyMap<string, ReadonlyMap<string, WorkAuthorization>>,
  listWorkSessions: () => Promise<LiveWorkSessionRecord[]>,
) {
  return async (sessionId: string, callId?: string): Promise<LiveWorkSessionRecord> => {
    const targets = callId !== undefined ? [authorizedTargets.get(callId)] : [...authorizedTargets.values()];
    const grants = targets.flatMap((sessions) => sessions?.get(sessionId) ?? []);
    const identities = new Set(grants.map((item) => `${item.source}:${item.workspaceIdentity ?? ""}`));
    if ((callId !== undefined && grants.length !== 1) || identities.size > 1) {
      throw Object.assign(new Error("The session was not selected during this Live call or is ambiguous"), { errorCode: "LIVE_WORK_SCOPE_CHANGED" });
    }
    const authorization = grants[0];
    const matches = (await listWorkSessions()).filter((item) =>
      item.id === sessionId && (!authorization || item.source === authorization.source),
    );
    // A reopened call may have the same IDs and workspace but a different
    // grant. Never admit an operation based on the previous call's lookup.
    const revoked = callId !== undefined && authorizedTargets.get(callId)?.get(sessionId) !== authorization;
    if (revoked || matches.length !== 1) {
      throw Object.assign(new Error("The selected work session is no longer available or is ambiguous"), { errorCode: "LIVE_WORK_SESSION_UNAVAILABLE" });
    }
    const session = matches[0];
    if (authorization?.source === "desktop" && sessionWorkspaceIdentity(session) !== authorization.workspaceIdentity) {
      throw Object.assign(new Error("The selected Desktop workspace changed after authorization"), { errorCode: "LIVE_WORK_SCOPE_CHANGED" });
    }
    return session;
  };
}
