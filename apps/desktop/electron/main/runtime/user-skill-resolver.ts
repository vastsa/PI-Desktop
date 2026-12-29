import { ErrorCodes, isActiveInProject, type RemoteWorkspace, type UserSkillRecord } from "@pi-desktop/shared";
import type { Logger } from "../logger";
import { readRemoteSkill, remoteGlobalCatalog, remoteSkillCatalog } from "../remote/remote-workspace-skills";
import type { LoadedSkillDocument } from "../skill-document";
import type { RuntimeState } from "./context";
import type { SessionSkillScopes } from "./session-skill-scopes";

export function createUserSkillResolver(
  state: RuntimeState, projects: Map<string, string | null>, logger: Logger, scopes: SessionSkillScopes,
) {

  async function activeUserSkills(projectPath?: string, remote?: RemoteWorkspace): Promise<UserSkillRecord[]> {
    const host = state.host;
    if (!host?.isAvailable()) return [];
    try {
      if (projectPath?.startsWith("remote-project:")) {
        const result = await remoteSkillCatalog(host, projectPath, remote).catch((error: unknown) => {
          // Only an unsupported Host falls back. Any other failure may hide a
          // project document that shadows a global, so it exposes nothing.
          if (!(error instanceof Error) || error.message !== "REMOTE_SKILLS_UNSUPPORTED") throw error;
          return remoteGlobalCatalog(host, projectPath, remote);
        });
        return state.host === host ? result.active : [];
      }
      if (remote) {
        // A legacy remote session stores the remote directory itself as its
        // project path. Keep the globals it always saw, activated against that
        // identity, but never scan the path as a local project root.
        const result = await host.call<{ skills: UserSkillRecord[] }>("skills.list", {
          level: "global", projectPath: projectPath ?? null,
        });
        if (state.host !== host) return [];
        return (result.skills ?? []).filter((skill) => skill.enabled)
          .sort((left, right) => left.name.toLowerCase().localeCompare(right.name.toLowerCase()));
      }
      const result = await host.call<{ skills: UserSkillRecord[] }>("skills.active", {
        projectPath: projectPath ?? null,
      });
      return result.skills ?? [];
    } catch (error) {
      if (state.host === host && host.isAvailable() && (error as { errorCode?: string } | null)?.errorCode !== ErrorCodes.HOST_UNAVAILABLE) {
        logger.app("plugin", "warn", "skills list failed", { data: String(error) });
      }
      // An unavailable catalog is not an empty project: do not expose a
      // same-named global as a replacement for a previously published skill.
      return [];
    }
  }

  /**
   * Capture the binding a launch starts from. The catalog it reads stays
   * private to that launch until the Host admits its turn: a refused prompt,
   * or a launch that never starts a turn (a plugin completion, a voice
   * classifier), leaves the running turn's sources untouched.
   */
  function prepareLaunch(sessionId: string, remote?: RemoteWorkspace) {
    const host = state.host;
    const generation = scopes.generation(sessionId);
    return (projectPath: string | undefined, records: UserSkillRecord[]) => {
      const snapshot = records.map((item) => [item.id, item] as const);
      return (turnId: string) => {
        if (!remote) {
          scopes.set(sessionId, undefined);
          return;
        }
        if (host !== state.host || scopes.generation(sessionId) !== generation) {
          throw new Error("REMOTE_SKILLS_BINDING_CHANGED");
        }
        projects.set(sessionId, projectPath ?? null);
        scopes.set(sessionId, { remote, turnId, records: new Map(snapshot) });
      };
    };
  }

  async function loadUserSkillBody(
    id: string, projectPath: string | null, sessionId: string,
  ): Promise<LoadedSkillDocument | null> {
    if (id.includes("/")) return null;
    const host = state.host;
    if (!host || !projects.has(sessionId)) throw new Error("Skill session unavailable");
    const scope = scopes.get(sessionId);
    const current = () => state.host === host && projects.get(sessionId) === projectPath && scopes.get(sessionId) === scope;
    const published = scope?.records.get(id);
    if (scope || projectPath?.startsWith("remote-project:")) {
      if (!scope || !projectPath || !published || !current()) throw new Error("REMOTE_SKILL_NO_LONGER_AVAILABLE");
      if (published.level === "project") {
        const document = await readRemoteSkill(host, projectPath, scope.remote, published);
        if (!current()) throw new Error("REMOTE_SKILLS_BINDING_CHANGED");
        return document;
      }
      // Never let an implicit project lookup interpret an opaque identity as a local path.
      if (published.level !== "global") throw new Error("REMOTE_SKILL_NO_LONGER_AVAILABLE");
    }
    const { skill, body } = await host.call<{ skill: UserSkillRecord | null; body: string | null }>(
      "skills.read", { id, projectPath, ...(scope ? { level: "global" } : {}) },
    );
    if (!current() || (published && published.path !== skill?.path)) throw new Error("Skill source changed");
    if (!skill || typeof body !== "string") return null;
    if (!isActiveInProject(skill, projectPath)) throw new Error(`skill "${id}" is not enabled for this project`);
    return { id: skill.id, name: skill.name, body, location: skill.path };
  }

  return { activeUserSkills, prepareLaunch, loadUserSkillBody };
}
