import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ModeClaimResult, ModeDefinition, ModeTurnContext } from "@pi-desktop/shared";
import { Type } from "typebox";
import { composedBuiltin } from "../builtin-composed-modes.js";
import type { RuntimeHost } from "../host-client.js";

/** Only an in-turn entry has an objective distinct from the original request. */
function planEntrySnapshot(): ModeDefinition {
  const { definition } = composedBuiltin("plan");
  const workflow = definition.composition;
  const draft = definition.stages.find(({ id }) => id === workflow?.entry)?.composition;
  if (!workflow || !draft) throw new Error("The shipped Plan draft is missing.");
  workflow.objective = true;
  draft.inputs = ["objective"];
  return definition;
}

/** The model supplies the objective, never a definition or a turn identity. */
export function createComposedPlanEntryTool(deps: {
  host: Pick<RuntimeHost, "call">;
  sessionId: string;
  currentClaim(): { runId: string; turnId: string } | undefined;
  activate(turnId: string, definition: ModeDefinition, turn: ModeTurnContext): Promise<void>;
}): AgentTool {
  return {
    name: "EnterPlanMode",
    label: "Enter Plan Mode",
    description: "Hand the current turn to the built-in read-only Plan draft. Provide the planning objective based on the user request. Do not implement until the user approves the plan.",
    parameters: Type.Object({ objective: Type.String({ minLength: 1 }) }),
    executionMode: "sequential",
    execute: async (_toolCallId, params) => {
      const objective = params && typeof params === "object" && "objective" in params && typeof params.objective === "string"
        ? params.objective.trim() : "";
      if (!objective) throw new Error("A planning objective is required.");
      const claim = deps.currentClaim();
      if (!claim) throw new Error("Only the live composed Agent turn can enter Plan mode.");
      const { claimed, run, definition, enteredStage, workflowInputs } = await deps.host.call<ModeClaimResult>(
        "modes.enterPlan",
        { sessionId: deps.sessionId, ...claim, objective, modeSnapshot: planEntrySnapshot() },
      );
      if (!claimed || !run || run.activeTurnId !== claim.turnId || run.modeId !== "plan" ||
          definition?.id !== "plan" || !definition.composition || !workflowInputs) {
        throw new Error("The host did not return the composed Plan claim for this turn.");
      }
      await deps.activate(claim.turnId, definition, {
        runId: run.id, stageId: run.stageId, origin: "user", enteredStage,
        input: run.input, artifactPaths: run.artifactPaths, workflowInputs,
        workflowBudget: { maxTurns: run.maxTurns, maxTokens: run.maxTokens,
          roundsCompleted: run.roundsCompleted, tokensUsed: run.tokensUsed, ...(run.stageUsage ? { stageUsage: run.stageUsage } : {}) },
      });
      return {
        content: [{ type: "text", text: "The same turn is now in the read-only Plan draft. Investigate the objective and submit the plan with CompleteStage." }],
        details: { mode: "plan", kind: "plan", planningState: "planning" },
      };
    },
  };
}
