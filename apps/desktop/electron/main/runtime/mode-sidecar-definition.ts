import { modeStage, type ModeDefinition } from "@pi-desktop/shared";
import { isModeSkillId } from "./mode-skills";

export type SidecarModeDefinition = Omit<ModeDefinition, "bundle">;

/** Keep bundle metadata in the catalog and Host snapshot. The sidecar gets
 * the resolved subagent and skill catalogs separately from the definition. */
export function toSidecarModeDefinition({ bundle: _bundle, ...definition }: ModeDefinition): SidecarModeDefinition {
  return definition;
}

/** Apply execution only after the Host has returned the frozen stage. */
export function applyStageExecution<T extends { ptcBinding?: string }>(launch: {
  scriptTools?: T[];
  sidecarParams: { codemodeEnabled?: boolean; pluginTools?: T[] };
}, definition: ModeDefinition, stageId: string): void {
  if (definition.legacyPtc || !definition.composition) return;
  const execution = modeStage(definition, stageId)?.execution;
  if (execution === "ptc") {
    launch.sidecarParams.codemodeEnabled = true;
    if (launch.scriptTools) launch.sidecarParams.pluginTools = launch.scriptTools;
  } else if (execution === "direct") {
    delete launch.sidecarParams.codemodeEnabled;
    if (launch.sidecarParams.pluginTools) {
      launch.sidecarParams.pluginTools = launch.sidecarParams.pluginTools.map(tool => {
        const direct = { ...tool };
        delete direct.ptcBinding;
        return direct;
      });
    }
  }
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
