import type { ModeRun, ModeUpdateRequest, SessionGoal } from "@pi-desktop/shared";
import { goalsApi } from "./goals-api";
import { isGoalConflict, goalUpdateRequest, type GoalDraft } from "./goal-model";
import { modesApi } from "../modes/modes-api";

/**
 * What the goal bar does with a decision (issue #1995).
 *
 * Kept out of the component so the two-step save — the goal record, then the
 * run that is already executing it — is one testable unit. Editing the goal of
 * a session with an open Goal run must also rewrite the run's input, because
 * that is what the next turn reads (#62).
 */

export type GoalActionDeps = {
  updateGoal: (request: Parameters<typeof goalsApi.update>[0]) => Promise<SessionGoal | null>;
  setGoalStatus: (request: Parameters<typeof goalsApi.setStatus>[0]) => Promise<SessionGoal | null>;
  clearGoal: (sessionId: string) => Promise<unknown>;
  updateRun: (request: ModeUpdateRequest) => Promise<unknown>;
};

/** The real bridge; tests pass their own. */
export const goalActionDeps: GoalActionDeps = {
  updateGoal: (request) => goalsApi.update(request),
  setGoalStatus: (request) => goalsApi.setStatus(request),
  clearGoal: (sessionId) => goalsApi.clear(sessionId),
  updateRun: (request) => modesApi.updateRun(request),
};

export type GoalEditOutcome =
  /** The draft changed nothing; no call was made. */
  | { status: "unchanged" }
  /** The draft cannot be sent (blank objective, out-of-range budget). */
  | { status: "invalid" }
  /** Another writer moved the revision first; the bar asks to reload. */
  | { status: "conflict" }
  | { status: "saved"; goal: SessionGoal | null; runSynced: boolean };

/** The open Goal run this objective also belongs to, if there is one. */
function goalRunFor(run: ModeRun | null | undefined): ModeRun | null {
  return run && run.modeId === "goal" ? run : null;
}

/**
 * Save an edited goal, then push the new objective into the open Goal run so
 * the next turn works on it. A run edit that fails keeps the goal edit — the
 * user's next message still carries the new objective — and reports it.
 */
export async function saveGoalEdit(
  input: { goal: SessionGoal; draft: GoalDraft; run?: ModeRun | null },
  deps: GoalActionDeps = goalActionDeps,
): Promise<GoalEditOutcome> {
  const request = goalUpdateRequest(input.goal, input.draft);
  if (request === "invalid") return { status: "invalid" };
  if (request === null) return { status: "unchanged" };
  let goal: SessionGoal | null;
  try {
    goal = await deps.updateGoal(request);
  } catch (error) {
    if (isGoalConflict(error)) return { status: "conflict" };
    throw error;
  }
  const run = goalRunFor(input.run);
  const objective = request.objective;
  const nextMaxTurns = request.maxTurns !== undefined && request.maxTurns !== null
    ? Math.max(0, request.maxTurns - input.goal.turnsUsed)
    : request.maxTurns === null ? null : run?.maxTurns;
  const nextMaxTokens = request.maxTokens !== undefined && request.maxTokens !== null
    ? Math.max(0, request.maxTokens - input.goal.tokensUsed)
    : request.maxTokens === null ? null : run?.maxTokens;
  const budgetChanged = !!run && (
    (request.maxTurns !== undefined && request.maxTurns !== (run.maxTurns === null ? null : run.maxTurns + input.goal.turnsUsed)) ||
    (request.maxTokens !== undefined && request.maxTokens !== (run.maxTokens === null ? null : run.maxTokens + input.goal.tokensUsed))
  );
  if (!run || ((objective === undefined || run.input === objective) && !budgetChanged)) {
    return { status: "saved", goal, runSynced: false };
  }
  try {
    await deps.updateRun({
      sessionId: run.sessionId,
      runId: run.id,
      expectedRevision: run.revision,
      ...(objective !== undefined && run.input !== objective ? { input: objective } : {}),
      ...(budgetChanged ? { budget: {
        maxTurns: nextMaxTurns ?? null,
        maxTokens: nextMaxTokens ?? null,
      } } : {}),
    });
    return { status: "saved", goal, runSynced: true };
  } catch {
    // The goal edit stands; the run keeps its previous snapshot until the
    // next Goal start, which remains visible in the unified run status bar.
    return { status: "saved", goal, runSynced: false };
  }
}

/** Pause or resume the goal; both directions are a revision-checked swap. */
export async function setGoalPaused(
  goal: SessionGoal,
  paused: boolean,
  deps: GoalActionDeps = goalActionDeps,
): Promise<SessionGoal | null> {
  return deps.setGoalStatus({
    sessionId: goal.sessionId,
    status: paused ? "paused" : "active",
    expectedRevision: goal.revision,
  });
}

/** Forget the goal entirely. */
export async function clearGoal(goal: SessionGoal, deps: GoalActionDeps = goalActionDeps): Promise<void> {
  await deps.clearGoal(goal.sessionId);
}
