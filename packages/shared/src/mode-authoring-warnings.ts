import { stageRoutes } from "./mode-stage-routes.js";
import type { ModeDefinition } from "./mode-definition.js";
import type { ModeAuthoringAdvice, ModeDocumentValidation } from "./types/mode-runs.js";

/** Read-only editor diagnostics: these combinations are legal and remain executable. */
export function modeAuthoringWarnings(definition: ModeDefinition): Pick<ModeDocumentValidation, "advice"> {
  if (!definition.composition) return {};
  const advice: ModeAuthoringAdvice[] = [];
  const writesHistory = definition.stages.some((stage) => stage.composition?.output.history);
  for (const stage of definition.stages) {
    const { id, composition } = stage;
    if (!composition) continue;
    const path = `stages.${id}`;
    const readsHistory = composition.inputs.includes("history");
    const conditions = new Set(composition.guidance.flatMap((g) => typeof g === "object" && g.when ? [g.when] : []));
    if (!readsHistory && conditions.has("hasHistory")) advice.push({ path: `${path}.guidance`, kind: "historyInputMissing" });
    if (readsHistory && !writesHistory) advice.push({ path: `${path}.inputs`, kind: "historyOutputMissing" });
    if (definition.budget.maxTurns === null && conditions.has("lastTurn")) advice.push({ path: `${path}.guidance`, kind: "unlimitedLastTurn" });
    if (composition.budget?.maxTurns == null && conditions.has("lastStageTurn")) {
      advice.push({ path: `${path}.guidance`, kind: "unlimitedLastStageTurn" });
    }
    if (composition.objective !== undefined && stageRoutes({ exit: stage.exit, composition }).some(({ to }) =>
      typeof to === "object" && to.stage === id)) {
      advice.push({ path: `${path}.objective`, kind: "selfLoopObjective" });
    }
  }
  return advice.length ? { advice } : {};
}
