/**
 * Due autonomous goals (issue #1995 layer 2).
 *
 * host-core owns the goal, its deadline and the run state machine. This module
 * only turns the Host's due list into a continuation turn through the existing
 * mode-run admission, so the scheduled runner's single 30 s tick owns it and no
 * second timer exists. The deadline is cleared only after the dispatch has
 * succeeded. If cleanup fails, later ticks retry that cleanup without
 * dispatching the accepted checkpoint again.
 */
import type { GoalDueResult, GoalResult, GoalResumeDueRequest, GoalResumeDueResult } from "@pi-desktop/shared";

/** Model-facing content of a Host-started resumption; the stage brief carries the rest. */
export const GOAL_RESUME_CONTENT =
  "The goal's waiting period is over. Continue the objective from the goal artifact and the stage brief.";

/** Failures that another tick may fix: the session, not the goal, is in the way. */
const RETRIABLE_ERRORS = new Set([
  "MODE_CLAIM_REJECTED",
  "MODE_REVISION_CONFLICT",
  "MODE_RUN_ACTIVE",
  "HOST_UNAVAILABLE",
  "AGENT_UNAVAILABLE",
]);

type Host = { call<T = unknown>(method: string, params?: unknown): Promise<T> };

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const data = (error as { data?: unknown }).data;
  const nested = typeof data === "object" && data !== null
    ? (data as { errorCode?: unknown }).errorCode
    : undefined;
  if (typeof nested === "string") return nested;
  const own = (error as { errorCode?: unknown }).errorCode;
  return typeof own === "string" ? own : undefined;
}

export type GoalResumptions = { tick: () => Promise<void> };

export function createGoalResumptions(options: {
  getHost: () => Host | null;
  /** Starts a Host-origin turn through the Agent Host admission. */
  startContinuation: (sessionId: string) => Promise<unknown>;
  report: (error: unknown) => void;
  isQuitting: () => boolean;
}): GoalResumptions {
  const inFlight = new Set<string>();
  type Checkpoint = GoalResumeDueRequest["expectedDue"];
  const pendingCleanup = new WeakMap<Host, Map<string, Checkpoint>>();

  function sameCheckpoint(a: Checkpoint, b: Checkpoint): boolean {
    return a.dueId === b.dueId && a.nextDueAt === b.nextDueAt && a.lastRunId === b.lastRunId;
  }

  async function clearAccepted(
    host: Host, request: GoalResumeDueRequest, pending: Map<string, Checkpoint>, reportFailure: boolean,
  ): Promise<void> {
    if (options.isQuitting() || options.getHost() !== host) return;
    try {
      await host.call("goals.setNextDue", { ...request, nextDueAt: null });
      pending.delete(request.sessionId);
    } catch (error) {
      if (errorCode(error) !== "GOAL_REVISION_CONFLICT") {
        if (reportFailure) options.report(error);
        return;
      }
      // Only accepted cleanup may refresh the revision, and only for the
      // identical checkpoint. A new checkpoint can have the same time/run.
      try {
        const { goal } = await host.call<GoalResult>("goals.get", { sessionId: request.sessionId });
        if (options.isQuitting() || options.getHost() !== host) return;
        if (!goal || goal.status !== "active" || !goal.dueId || goal.nextDueAt === null ||
            !sameCheckpoint(request.expectedDue, { ...goal, dueId: goal.dueId, nextDueAt: goal.nextDueAt })) {
          pending.delete(request.sessionId);
          return;
        }
        await host.call("goals.setNextDue", {
          sessionId: request.sessionId,
          expectedDue: { ...request.expectedDue, revision: goal.revision },
          nextDueAt: null,
        });
        pending.delete(request.sessionId);
      } catch (refreshError) {
        // Another edit may win the retry. The next poll can still clear
        // this accepted checkpoint without dispatching it again.
        if (errorCode(refreshError) !== "GOAL_REVISION_CONFLICT" && reportFailure) options.report(refreshError);
      }
    }
  }

  async function resume(host: Host, request: GoalResumeDueRequest): Promise<boolean> {
    const result = await host.call<GoalResumeDueResult>("goals.resumeDue", request);
    if (!result.continue || options.isQuitting() || options.getHost() !== host) return false;
    await options.startContinuation(request.sessionId);
    return true;
  }

  return {
    async tick(): Promise<void> {
      if (options.isQuitting()) return;
      const host = options.getHost();
      if (!host) return;
      const { goals } = await host.call<GoalDueResult>("goals.due");
      let pending = pendingCleanup.get(host);
      if (!pending) pendingCleanup.set(host, pending = new Map());
      const dueSessions = new Set((goals ?? []).map(goal => goal.sessionId));
      for (const sessionId of pending.keys()) {
        if (!dueSessions.has(sessionId) && !inFlight.has(sessionId)) pending.delete(sessionId);
      }
      for (const goal of goals ?? []) {
        if (options.isQuitting() || options.getHost() !== host) return;
        const { sessionId, revision, nextDueAt, lastRunId, dueId } = goal;
        if (nextDueAt === null || !dueId || inFlight.has(sessionId)) continue;
        const request = { sessionId, expectedDue: { revision, nextDueAt, lastRunId, dueId } };
        inFlight.add(sessionId);
        try {
          const accepted = pending.get(sessionId);
          if (accepted && sameCheckpoint(accepted, request.expectedDue)) {
            await clearAccepted(host, request, pending, false);
            continue;
          }
          pending.delete(sessionId);
          let dispatched: boolean;
          try {
            dispatched = await resume(host, request);
          } catch (error) {
            if (errorCode(error) === "GOAL_REVISION_CONFLICT") continue;
            options.report(error);
            if (RETRIABLE_ERRORS.has(errorCode(error) ?? "")) {
              // A retriable failure keeps the deadline and is backfilled to now
              // so an old deadline does not depend on the due-list threshold.
              await host
                .call("goals.setNextDue", { ...request, nextDueAt: Date.now() })
                .catch(options.report);
            } else {
              // A permanent failure must leave the due list: every tick would
              // otherwise rediscover the same goal and report the same error.
              // Only this checkpoint may be paused or cleared.
              await host
                .call("goals.setStatus", {
                  ...request,
                  status: "paused",
                  expectedRevision: revision,
                })
                .catch(async (statusError: unknown) => {
                  if (errorCode(statusError) === "GOAL_REVISION_CONFLICT") return;
                  options.report(statusError);
                  await host
                    .call("goals.setNextDue", { ...request, nextDueAt: null })
                    .catch(options.report);
                });
            }
            continue;
          }
          if (dispatched) {
            pending.set(sessionId, request.expectedDue);
            await clearAccepted(host, request, pending, true);
          }
        } finally {
          inFlight.delete(sessionId);
        }
      }
    },
  };
}
