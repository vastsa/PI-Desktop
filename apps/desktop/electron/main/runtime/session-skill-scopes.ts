import type { RemoteWorkspace, UserSkillRecord } from "@pi-desktop/shared";

/** The user Skills one admitted turn advertised, and the binding they were read through. */
export type SkillScope = { remote: RemoteWorkspace; turnId: string; records: Map<string, UserSkillRecord> };

export type SessionSkillScopes = {
  get(sessionId: string): SkillScope | undefined;
  /** The user Skills `turnId` published; none once another turn, or no turn, owns the session. */
  published(sessionId: string, turnId: string): UserSkillRecord[];
  /** Replace the session's sources; only an admitted turn publishes. */
  set(sessionId: string, scope: SkillScope | undefined): void;
  /** Changes on delete, move and runtime restart, so a pending launch cannot publish across them. */
  generation(sessionId: string): string;
  revoke(sessionId: string): void;
  revokeAll(): void;
};

/**
 * One registry per session launch runtime, which prepares and publishes the
 * sources. Main passes that instance to the sidecar runtime and IPC.
 */
export function createSessionSkillScopes(): SessionSkillScopes {
  const scopes = new Map<string, SkillScope>();
  const revoked = new Map<string, number>();
  let epoch = 0;
  let all = 0;
  return {
    get: (sessionId) => scopes.get(sessionId),
    published(sessionId, turnId) {
      const scope = scopes.get(sessionId);
      return scope?.turnId === turnId ? [...scope.records.values()] : [];
    },
    set(sessionId, scope) {
      if (scope) scopes.set(sessionId, scope);
      else scopes.delete(sessionId);
    },
    generation: (sessionId) => `${all}:${revoked.get(sessionId) ?? 0}`,
    revoke(sessionId) {
      scopes.delete(sessionId);
      revoked.set(sessionId, ++epoch);
    },
    revokeAll() {
      scopes.clear();
      revoked.clear();
      all = ++epoch;
    },
  };
}
