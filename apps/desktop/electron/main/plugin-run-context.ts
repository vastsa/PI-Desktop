import { isAbsolute, relative, sep } from "node:path";
import { isActiveInProject, type UserSkillRecord } from "@pi-desktop/shared";
import type { PluginRunInput } from "@pi-desktop/plugin-sdk";
import type { HostProcess } from "./host-process";

const DEFAULT_RUN_PROMPT = "Answer in the user's language. Be concise, direct, and actionable.";

/** Metadata selects a project-local document. Only the run's pinned file reader opens it. */
export async function resolveRunSystem(
  input: Pick<PluginRunInput, "system" | "context">,
  projectPath: string | undefined,
  host: Pick<HostProcess, "call">,
  check: () => void,
  readDocument?: (path: string) => Promise<string>,
  identity?: { pluginId: string; runId: string; token: string },
): Promise<string | undefined> {
  const { projectInstructions, skills, memory, defaultPrompt } = input.context ?? {};
  if (!projectInstructions && !skills?.length && !memory && !defaultPrompt) return input.system;
  check();
  if ((projectInstructions || memory || skills?.length) && (!projectPath || !isAbsolute(projectPath))) {
    throw new Error("Project context requires a registered local project");
  }
  const sections: string[] = [];
  if (defaultPrompt) sections.push(DEFAULT_RUN_PROMPT);
  if (skills?.length && projectPath) {
    if (!readDocument || skills.some(id => !/^[A-Za-z0-9_-]+$/.test(id))) throw new Error("Skill not supported");
    const catalog = await host.call<{ skills: UserSkillRecord[] }>("skills.list", { level: "project", projectPath });
    check();
    for (const id of skills) {
      const row = catalog.skills.find(skill => skill.id === id);
      if (!row || row.level !== "project" || !row.projectPath || relative(projectPath, row.projectPath) ||
        !row.enabled || !isActiveInProject(row, projectPath)) throw new Error("Skill not active in this project");
      const path = relative(projectPath, row.path);
      if (!path || isAbsolute(path) || path.split(sep).includes("..")) throw new Error("Skill outside project");
      const body = await readDocument(path);
      check();
      if (!body) throw new Error("Skill unavailable");
      sections.push("## Project skill: " + id + "\n\n" + body);
    }
  }
  if (projectInstructions) {
    if (!readDocument) throw new Error("Project reader unavailable");
    const instructions = await readDocument("AGENTS.md");
    check();
    if (instructions) sections.push("## Project instructions (AGENTS.md)\n\n" + instructions);
  }
  if (memory && projectPath) {
    if (!identity) throw new Error("Project memory requires a live run");
    const result = await host.call<{ memory: { content: string } }>("pluginAgent.check", { ...identity, includeMemory: true });
    check();
    if (typeof result?.memory?.content !== "string") throw new Error("Project memory is unavailable");
    const content = result.memory.content.trim();
    if (content) sections.push("## Project memory\n\n" + content);
  }
  check();
  if (!sections.length) return input.system;
  if (input.system) sections.push(input.system);
  const system = sections.join("\n\n");
  if (system.length > 262144) throw new Error("Project context exceeds run limit");
  return system;
}
