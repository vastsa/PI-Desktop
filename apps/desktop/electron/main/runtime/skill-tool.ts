import { assertBuiltinSkillEnabled, loadBuiltinSkillBody } from "../builtin-skills";
import { formatSkillToolContent, type LoadedSkillDocument } from "../skill-document";

export type SkillToolDependencies = {
  sessionProjects: ReadonlyMap<string, string | null>;
  plugins: {
    getSkills: () => readonly { id: string; pluginId: string }[];
    loadSkillBody: (id: string) => LoadedSkillDocument;
  };
  pluginActiveInProject: (pluginId: string, projectPath: string | null) => boolean;
  activeUserSkills: (projectPath: string | undefined) => Promise<readonly { id: string }[]>;
  loadUserSkillBody: (id: string, projectPath: string | null) => Promise<LoadedSkillDocument | null>;
  /** Non-mode ids return null; unavailable mode-scoped ids throw, never fall back. */
  loadModeSkillBody?: (id: string, sessionId: string) => Promise<LoadedSkillDocument | null>;
  disabledBuiltinSkills: () => Promise<string[]>;
};

/** The host-local Skill handler. Catalog entries are hints, not grants. */
export function createSkillTool({
  sessionProjects,
  plugins,
  pluginActiveInProject,
  activeUserSkills,
  loadUserSkillBody,
  loadModeSkillBody,
  disabledBuiltinSkills,
}: SkillToolDependencies) {
  return async ({ args, sessionId }: { args: unknown; sessionId: string }) => {
    const id = String((args as { id?: unknown })?.id ?? "").trim();
    if (!id) {
      return { ok: false, isError: true, content: "Skill: `id` is required. Use an id from the Skills section." };
    }
    const projectPath = sessionProjects.get(sessionId) ?? null;
    const activePluginSkills = () => plugins.getSkills().filter((skill) =>
      pluginActiveInProject(skill.pluginId, projectPath),
    );
    try {
      await assertBuiltinSkillEnabled(id, disabledBuiltinSkills);
      // Mode, built-in and user skills authorize independently. An empty mode
      // folder must not affect the global/project registries.
      let skill = (await loadModeSkillBody?.(id, sessionId)) ??
        loadBuiltinSkillBody(id) ??
        (await loadUserSkillBody(id, projectPath));
      if (!skill) {
        // A plugin may still be resident for a different project. Re-check its
        // scope before handing the caller a body, not only when listing it.
        if (!activePluginSkills().some((candidate) => candidate.id === id)) {
          throw new Error(`unknown skill: ${id}`);
        }
        skill = plugins.loadSkillBody(id);
      }
      return { ok: true, content: formatSkillToolContent(skill) };
    } catch (error) {
      const userIds = (await activeUserSkills(projectPath ?? undefined)).map((skill) => skill.id);
      const pluginIds = activePluginSkills().map((skill) => skill.id);
      const available = [...userIds, ...pluginIds].join(", ");
      return {
        ok: false,
        isError: true,
        content: `Skill: ${error instanceof Error ? error.message : String(error)}.${
          available ? ` Available skills: ${available}.` : ""
        }`,
      };
    }
  };
}
