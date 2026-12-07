import { create } from "zustand";
import { modesApi } from "./modes-api";
import { modeControlRequest } from "./mode-run-model";

/** The picker has a pending intention, not a new session mode. Keep the draft
 * editable but do not dispatch it using the old mode while the Host settles. */
export const usePlanHandoffs = create<Record<string, object>>(() => ({}));

export async function selectPlanAfterGoal(sessionId: string, timing: "pauseAfterTurn" | "interrupt",
  isCurrent: () => boolean, configure: (settledGoal: boolean) => Promise<void>) {
  const token = {};
  usePlanHandoffs.setState({ [sessionId]: token });
  try {
    const run = await modesApi.getRun(sessionId);
    if (!isCurrent()) return;
    const goal = run?.modeId === "goal" && Boolean(run.composition);
    if (goal && (run.state !== "paused" || run.activeTurnId)) {
      await modesApi.controlRun(modeControlRequest(run, timing));
    }
    if (isCurrent()) await configure(goal);
  } finally {
    if (usePlanHandoffs.getState()[sessionId] === token) {
      const { [sessionId]: _finished, ...pending } = usePlanHandoffs.getState();
      usePlanHandoffs.setState(pending, true);
    }
  }
}
