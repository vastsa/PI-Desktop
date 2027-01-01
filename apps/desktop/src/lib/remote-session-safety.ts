import type { SessionCapabilities, SessionSummary } from "@pi-desktop/shared";

export function isRemoteSession(session?: Pick<SessionSummary, "id" | "source"> | null): boolean {
  return session?.source === "remote" || session?.id?.startsWith("remote:") === true;
}

/** Local summary changes do not affect the work panel's routing or content. */
export function selectActiveRemoteSession(state: {
  activeSessionId?: string;
  sessions: readonly SessionSummary[];
}) {
  const session = state.sessions.find(item => item.id === state.activeSessionId);
  return isRemoteSession(session) ? session : undefined;
}

/** Missing capabilities preserve local behavior, but never grant remote local access. */
export function sessionAllows(
  session: Pick<SessionSummary, "id" | "source" | "capabilities"> | undefined,
  capability: keyof SessionCapabilities,
): boolean {
  if (isRemoteSession(session)) {
    return ["canPrompt", "canStop", "canRefresh", "canReadWorkspace"].includes(capability)
      && session?.capabilities?.[capability] === true;
  }
  return session?.capabilities?.[capability] !== false;
}

/**
 * A local agent bound to a remote workspace runs its file tools on the remote
 * host, so files staged on this computer are unreadable to it. A draft with no
 * session yet inherits the remote workspace it will materialize into.
 */
export function usesRemoteWorkspace(
  session: Pick<SessionSummary, "remoteWorkspace"> | undefined,
  activeSessionId: string | null | undefined,
  workspaceRemote: boolean,
): boolean {
  if (session) return Boolean(session.remoteWorkspace);
  return !activeSessionId && workspaceRemote;
}

/** A remote path is display data, not an Electron workspace activation target. */
export function safeSessionSummary<T extends SessionSummary>(session: T): T {
  if (!isRemoteSession(session)) return session;
  const { projectPath: _localPath, ...safe } = session;
  return { ...safe, source: "remote" } as T;
}
