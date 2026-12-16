import type { ModeDefinition } from "@pi-desktop/shared";
import { isModeSkillId } from "./mode-skills";

export type SidecarModeDefinition = Omit<ModeDefinition, "bundle">;

/** Keep bundle metadata in the catalog and Host snapshot. The sidecar gets
 * the resolved subagent and skill catalogs separately from the definition. */
export function toSidecarModeDefinition({ bundle: _bundle, ...definition }: ModeDefinition): SidecarModeDefinition {
  return definition;
}

/** Launch discovery precedes the Host claim. A restored legacy override can
 * share the claimed ID, but its private resources do not belong to the recipe. */
export function isolateShippedResources(params: {
  pluginSkills?: { id: string }[];
  subagents?: { modeOwner?: string }[];
}): void {
  if (params.pluginSkills) params.pluginSkills = params.pluginSkills.filter(skill => !isModeSkillId(skill.id));
  if (params.subagents) params.subagents = params.subagents.filter(role => !role.modeOwner);
}
