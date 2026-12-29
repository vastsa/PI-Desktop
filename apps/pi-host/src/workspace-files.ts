import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, sep } from "node:path";
import { RacpError } from "@pi-desktop/agent-host";
import { loadProjectInstructions } from "@pi-desktop/agent-runtime";
import { collectWorkspaceDiff, getWorkspaceFileIndex, isChatRefOutsideRoots, listDir, readOpenableFile, readOpenableImage, resolveChatFileRefResult } from "@pi-desktop/host-runtime";
import type { RacpHostOperations } from "@pi-desktop/racp";

type SkillService = {
  browseRoot: string;
  /** A project registered outside the browse root is still a workspace. */
  isRegisteredRoot?: (path: string) => Promise<boolean>;
  getHost(): { call(method: string, params: Record<string, string>): Promise<unknown> } | null;
};

async function workspaceSkill(service: SkillService | undefined, path: string, id?: string) {
  if (!service) throw new RacpError("CAPABILITY_UNAVAILABLE", "workspace Skills are unavailable");
  const browseRoot = await realpath(service.browseRoot).catch(() => undefined);
  const rel = browseRoot === undefined ? undefined : relative(browseRoot, path);
  const insideBrowseRoot = rel !== undefined && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  if (!insideBrowseRoot && !(await service.isRegisteredRoot?.(path))) {
    throw new RacpError("REMOTE_PATH_FORBIDDEN", "workspace is outside the browsable root and not a registered project");
  }
  const host = service.getHost();
  if (!host) throw new RacpError("AGENT_UNAVAILABLE", "host-core is not running");
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      id === undefined ? host.call("skills.workspaceList", { path }) : host.call("skills.workspaceRead", { path, id }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RacpError("AGENT_UNAVAILABLE", "workspace Skill request timed out")), 10_000);
      }),
    ]);
  } catch (error) {
    if (error instanceof RacpError) throw error;
    const message = error instanceof Error ? error.message : "";
    if (/SKILL_LIMIT_EXCEEDED/.test(message)) throw new RacpError("PAYLOAD_TOO_LARGE", "workspace Skill limit exceeded");
    if (/permission denied|forbidden/i.test(message)) throw new RacpError("REMOTE_PATH_FORBIDDEN", "workspace Skills cannot be read");
    if (/unknown method|method not found/i.test(message)) throw new RacpError("CAPABILITY_UNAVAILABLE", "host-core lacks workspace Skills");
    throw new RacpError("INTERNAL", "workspace Skill request failed");
  } finally {
    clearTimeout(timer);
  }
}

/** File views are rooted in the explicit SSH workspace, without Host sessions. */
export function createWorkspaceFiles(service?: SkillService): NonNullable<RacpHostOperations["workspaceFiles"]> {
  return { async read(input) {
    if (!isAbsolute(input.path) || /[\u0000-\u001f]/.test(input.path)) throw new RacpError("INVALID_ARGUMENT", "invalid workspace root");
    const root = await realpath(input.path).catch(() => undefined);
    if (!root || !(await stat(root)).isDirectory()) throw new RacpError("REMOTE_PATH_NOT_FOUND", "workspace directory is unavailable");
    if (input.operation === "skills.list" || input.operation === "skills.read") {
      if (relative(input.path, root) !== "") {
        throw new RacpError("REMOTE_PATH_FORBIDDEN", "selected Skill workspace is no longer canonical");
      }
      return workspaceSkill(service, root, input.operation === "skills.read" ? input.id : undefined);
    }
    const ref = input.ref ?? "";
    try {
      switch (input.operation) {
        case "list": return { entries: await listDir(root, ref) };
        case "read": return await readOpenableFile(ref, root, [], input.mimeType);
        case "image": return await readOpenableImage(ref, root, [], input.mimeType);
        case "index": return await getWorkspaceFileIndex(root);
        case "diff": return await collectWorkspaceDiff(root);
        case "instructions": return (await loadProjectInstructions(root)) ?? { entries: [] };
        case "resolve": {
          const roots = { project: [{ path: root, name: basename(root), primary: true }] };
          if (await isChatRefOutsideRoots(ref, roots)) return { match: null, reason: "outside-allowed-roots" };
          return await resolveChatFileRefResult(ref, roots);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/escapes workspace root|outside allowed roots|not openable/.test(message)) throw new RacpError("REMOTE_PATH_FORBIDDEN", message);
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") throw new RacpError("REMOTE_PATH_NOT_FOUND", message);
      throw error;
    }
  } };
}
