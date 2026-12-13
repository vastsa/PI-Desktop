import { ErrorCodes, isActiveInProject, type RemoteWorkspace, type UserSkillRecord } from "@pi-desktop/shared";
import type { Logger } from "../logger";
import { readRemoteSkill, remoteSkillCatalog } from "../remote/remote-workspace-skills";
import type { LoadedSkillDocument } from "../skill-document";
import type { RuntimeState } from "./context";
import { sessionSkillScopes } from "./session-skill-scopes";

export function createUserSkillResolver(
  state: RuntimeState, projects: Map<string, string | null>, logger: Logger,
) {
  const scopes = sessionSkillScopes(projects);

  async function activeUserSkills(projectPath?: string, remote?: RemoteWorkspace): Promise<UserSkillRecord[]> {
    const host = state.host;
    if (!host?.isAvailable()) return [];
    try {
      if (projectPath?.startsWith("remote-project:")) {
        const result = await remoteSkillCatalog(host, projectPath, remote);
        return state.host === host ? result.active : [];
      }
      if (remote) throw new Error("REMOTE_SKILLS_BINDING_CHANGED");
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

  // A menu refresh never replaces the sources advertised by an active turn.
  function beginLaunch(sessionId: string, remote?: RemoteWorkspace) {
    scopes.delete(sessionId);
    if (!remote) return undefined;
    const scope = { remote, records: new Map<string, UserSkillRecord>() };
    scopes.set(sessionId, scope);
    const host = state.host;
    return (projectPath: string | undefined, records: UserSkillRecord[]) => {
      if (host !== state.host || scopes.get(sessionId) !== scope) {
        throw new Error("REMOTE_SKILLS_BINDING_CHANGED");
      }
      projects.set(sessionId, projectPath ?? null);
      for (const item of records) scope.records.set(item.id, item);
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

  return { activeUserSkills, beginLaunch, loadUserSkillBody };
}
