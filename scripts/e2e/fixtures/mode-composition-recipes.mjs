import { parse, stringify } from "yaml";
import { workflowStarterDraft } from "../../../apps/desktop/src/features/modes/mode-creation-templates.ts";

export function modeCompositionRecipe(recipe, id = `offline-${recipe}`) {
  if (recipe === "review") {
    return { source: [
      "version: 3", `id: ${id}`, "ui: {icon: search, overlays: []}", "entry: inspect",
      "objective: fromRequest", "budget: {maxTurns: 2}", "artifacts: {proof: {storage: working}}",
      "stages:", "  inspect:", "    permission: inspect", "    prompt: Review the evidence.",
      "    inputs: [objective, history]", "    output: [reply, history, 'artifact:proof']",
      "    gates: [{require: proof}]", "    next: {onPass: finish, onUnmet: inspect, onInterrupt: pause}", "",
    ].join("\n"), prompt: "", agents: {} };
  }

  const draft = workflowStarterDraft(recipe === "delivery" ? "plan" : recipe, {
    id, label: id, description: "Offline recipe",
  });
  if (recipe === "delivery") {
    const definition = parse(draft.source);
    definition.objective = "fromRequest";
    definition.budget = { maxTurns: 4 };
    definition.stages.draft.next.onPass.approval = "manual";
    definition.artifacts.proof = { path: "reports/{runId}/proof.md", headings: ["Proof"] };
    Object.assign(definition.stages.implement, {
      inputs: ["objective", "approved:plan", "history"], output: ["reply", "artifact:proof", "history"],
      gates: [{ require: "proof" }],
      next: { ...definition.stages.implement.next, onUnmet: { stage: "implement", approval: "none" } },
    });
    draft.source = stringify(definition);
  }
  return draft;
}
