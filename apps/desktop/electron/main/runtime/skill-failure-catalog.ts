import type { RemoteWorkspace, UserSkillRecord } from "@pi-desktop/shared";
import type { SessionSkillScopes } from "./session-skill-scopes";

type Host = {
  isAvailable(): boolean;
  call<T>(method: string, params?: Record<string, unknown>): Promise<T>;
};

/**
 * User Skills named in a `Skill` tool failure. A legacy remote session stores
 * the remote directory as `projectPath`; listing without the remote binding
 * would scan that path on this machine.
 */
export async function userSkillsForSkillFailure(input: {
  sessionId: string;
  projectPath: string | null;
  skillScopes: Pick<SessionSkillScopes, "get">;
  host: Host | null;
  activeUserSkills: (
    projectPath: string | undefined,
    remote?: RemoteWorkspace,
  ) => Promise<UserSkillRecord[]>;
}): Promise<UserSkillRecord[]> {
  const binding = await remoteWorkspaceForSkillCatalog(input);
  const catalogPath =
    binding.classified ||
    !input.projectPath ||
    input.projectPath.startsWith("remote-project:")
      ? (input.projectPath ?? undefined)
      : undefined;
  return input.activeUserSkills(catalogPath, binding.remote);
}

async function remoteWorkspaceForSkillCatalog(input: {
  sessionId: string;
  skillScopes: Pick<SessionSkillScopes, "get">;
  host: Host | null;
}): Promise<{ remote?: RemoteWorkspace; classified: boolean }> {
  const scoped = input.skillScopes.get(input.sessionId)?.remote;
  if (scoped) return { remote: scoped, classified: true };
  const host = input.host;
  if (!host?.isAvailable()) return { classified: false };
  try {
    const result = await host.call<{
      session?: { remoteWorkspace?: RemoteWorkspace } | null;
    }>("session.get", { id: input.sessionId, messageLimit: 1 });
    return { remote: result.session?.remoteWorkspace, classified: true };
  } catch {
    return { classified: false };
  }
}
