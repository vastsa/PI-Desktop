import {
  isWorkspaceSkillList,
  isWorkspaceSkillRead,
  type RemoteWorkspace,
  type UserSkillRecord,
  type WorkspaceFilesRequest,
  type WorkspaceSkillMetadata,
} from "@pi-desktop/shared";
import { getActiveRemoteHostsBoot } from "../bootstrap/remote-hosts";
import type { HostProcess } from "../host-process";
import type { LoadedSkillDocument } from "../skill-document";

type Host = Pick<HostProcess, "call">;
type Catalog = { active: UserSkillRecord[]; project: UserSkillRecord[] };

async function binding(host: Host, projectPath: string, expected?: RemoteWorkspace) {
  const { remote } = await host.call<{ remote?: RemoteWorkspace }>("skills.remoteBinding", { projectPath });
  if (!remote || (expected && (remote.hostKey !== expected.hostKey || remote.path !== expected.path))) {
    throw new Error("REMOTE_SKILLS_BINDING_CHANGED");
  }
  return remote;
}

async function request(remote: RemoteWorkspace, input: WorkspaceFilesRequest) {
  const boot = getActiveRemoteHostsBoot();
  if (!boot) throw new Error("REMOTE_SKILLS_DISCONNECTED");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      boot.workspaceFiles(remote.hostKey, input),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("REMOTE_SKILLS_TIMEOUT")), 15_000);
      }),
    ]);
    if (getActiveRemoteHostsBoot() !== boot) throw new Error("REMOTE_SKILLS_DISCONNECTED");
    return value;
  } catch (error) {
    // Older Hosts reject the new operation during request schema validation.
    const fields = error as { errorCode?: string; code?: string } | null;
    const code = fields?.errorCode ?? fields?.code;
    if (code === "INVALID_ARGUMENT" || code === "CAPABILITY_UNAVAILABLE" || code === "METHOD_NOT_FOUND") {
      throw new Error("REMOTE_SKILLS_UNSUPPORTED");
    }
    if (error instanceof Error && /^REMOTE_SKILLS_[A-Z_]+$/.test(error.message)) throw error;
    throw new Error(code && /^[A-Z_]{1,64}$/.test(code) ? code : "REMOTE_SKILLS_UNAVAILABLE");
  } finally {
    clearTimeout(timer);
  }
}

export async function remoteSkillCatalog(host: Host, projectPath: string, expected?: RemoteWorkspace) {
  const remote = await binding(host, projectPath, expected);
  const result = await request(remote, { path: remote.path, operation: "skills.list" });
  if (!isWorkspaceSkillList(result)) throw new Error("REMOTE_SKILLS_INVALID_RESPONSE");
  const catalog = await merge(host, projectPath, result.skills);
  await binding(host, projectPath, remote);
  return { ...catalog, remote };
}

/**
 * The catalog for a Host too old to list project Skills: locally activated
 * globals, with this project's overrides, exactly what such a session saw
 * before remote project Skills existed. That Host never offered a project
 * document, so no global can stand in for one a turn advertised.
 */
export async function remoteGlobalCatalog(host: Host, projectPath: string, expected?: RemoteWorkspace) {
  const remote = await binding(host, projectPath, expected);
  const catalog = await merge(host, projectPath, []);
  await binding(host, projectPath, remote);
  return { ...catalog, remote };
}

function merge(host: Host, projectPath: string, skills: WorkspaceSkillMetadata[]) {
  return host.call<Catalog>("skills.remoteCatalog", { projectPath, skills });
}

export async function listRemoteProjectSkills(host: Host, projectPath: string) {
  const { project, remote } = await remoteSkillCatalog(host, projectPath);
  return project.map((item) => ({ ...item, path: remoteLocation(remote, item.path) }));
}

function remoteLocation(remote: RemoteWorkspace, relative: string) {
  // Remote paths are display data, never resolve them against the Desktop cwd.
  return `${remote.path.replace(/[/\\]$/, "")}/${relative}`;
}

export async function readRemoteSkill(
  host: Host, projectPath: string, remote: RemoteWorkspace, published: UserSkillRecord,
): Promise<LoadedSkillDocument> {
  await binding(host, projectPath, remote);
  const result = await request(remote, { operation: "skills.read", path: remote.path, id: published.id });
  if (!isWorkspaceSkillRead(result) || !result.skill || typeof result.body !== "string"
    || result.skill.id !== published.id || result.skill.path !== published.path || result.skill.name !== published.name) {
    throw new Error("REMOTE_SKILL_NO_LONGER_AVAILABLE");
  }
  const { active } = await merge(host, projectPath, [result.skill]);
  await binding(host, projectPath, remote);
  if (!active.some((item) => item.level === "project" && item.id === published.id && item.enabled)) {
    throw new Error("REMOTE_SKILL_DISABLED");
  }
  return { id: published.id, name: published.name, body: result.body, location: remoteLocation(remote, published.path) };
}
