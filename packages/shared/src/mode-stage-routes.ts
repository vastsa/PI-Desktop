import type { ModeDestination, ModeGate, ModeStageComposition } from "./mode-definition.js";

export type GraphStage = { exit: readonly ModeGate[]; composition: ModeStageComposition };
export type StageRoute = { to: ModeDestination | "wait"; newApproval?: string };

/** Enumerate evaluated edges in gate order. Missing submissions are not evaluated gate outcomes. */
export function stageRoutes({ exit, composition }: GraphStage): StageRoute[] {
  const routes: StageRoute[] = [];
  const allUnmet = composition.unmetWait ? "wait" : composition.onUnmet ?? "finish";
  function walk(index: number, seenPass: boolean, seenFailure: boolean, newApproval?: string): void {
    if (index === exit.length) {
      const to = seenFailure ? (seenPass ? "finish" : allUnmet) : composition.onPass;
      routes.push({ to, newApproval });
      return;
    }
    const gate = exit[index];
    const id = composition.gateIds?.[index];
    for (const passed of [true, false]) {
      const approval = passed && gate.kind === "approve" ? gate.artifact : newApproval;
      const branches = passed ? composition.passById : composition.unmetById;
      if (id && branches && Object.hasOwn(branches, id)) routes.push({ to: branches[id], newApproval: approval });
      else walk(index + 1, seenPass || passed, seenFailure || !passed, approval);
    }
  }
  walk(0, false, false);
  return routes;
}
