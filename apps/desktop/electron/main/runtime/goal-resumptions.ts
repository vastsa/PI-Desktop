/**
 * Due autonomous goals (issue #1995 layer 2).
 *
 * host-core owns the goal, its deadline and the run state machine. This module
 * only turns the Host's due list into a continuation turn through the existing
 * mode-run admission, so the scheduled runner's single 30 s tick owns it and no
 * second timer exists. The deadline is cleared only after the dispatch has
 * succeeded: a crash before then leaves the goal due for another tick, while a
 * repeated dispatch is rejected by the run claim.
 */
import type { GoalDueResult, ModeRunResult } from "@pi-desktop/shared";

/** Model-facing content of a Host-started resumption; the stage brief carries the rest. */
export const GOAL_RESUME_CONTENT =
  "The goal's waiting period is over. Continue the objective from the goal artifact and the stage brief.";

/** The builtin Goal mode id; only its runs are resumed. */
const GOAL_MODE_ID = "goal";

/** Failures that another tick may fix: the session, not the goal, is in the way. */
const RETRIABLE_ERRORS = new Set([
  "MODE_CLAIM_REJECTED",
  "MODE_REVISION_CONFLICT",
  "MODE_RUN_ACTIVE",
  "HOST_UNAVAILABLE",
  "AGENT_UNAVAILABLE",
]);

type Host = { call<T = unknown>(method: string, params?: unknown): Promise<T> };

function failure(code: string, message: string): Error {
  return Object.assign(new Error(message), { errorCode: code });
}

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
  startDeferredContinuation?: (sessionId: string, resume: { runId: string; expectedRevision: number }) => Promise<unknown>;
  report: (error: unknown) => void;
  isQuitting: () => boolean;
}): GoalResumptions {
  const inFlight = new Set<string>();

  async function resume(host: Host, sessionId: string, lastRunId?: string | null): Promise<void> {
    const { run } = await host.call<ModeRunResult>("modes.get", { sessionId });
    // A v2 run has no session Goal. Never apply a legacy appointment to it.
    if (run?.composition || (lastRunId && run && run.id !== lastRunId)) return;
    if (!run || run.modeId !== GOAL_MODE_ID) {
      throw failure("MODE_RUN_NOT_FOUND", "the session has no open goal run");
    }
    if (run.activeTurnId) throw failure("MODE_CLAIM_REJECTED", "the goal run is busy");
    if (run.state === "budget_exhausted") {
      throw failure("MODE_RUN_CLOSED", "the goal run spent its turn budget");
    }
    if (run.state === "paused") {
      // Resume through the Host's own control semantics, then dispatch; the
      // turn claim is still the admission check.
      await host.call("modes.control", {
        sessionId,
        runId: run.id,
        expectedRevision: run.revision,
        action: "resume",
      });
    } else if (run.state !== "running") {
      throw failure("MODE_RUN_CLOSED", `the goal run is ${run.state}`);
    }
    await options.startContinuation(sessionId);
    // Only a successful dispatch clears the deadline. Until then the goal
    // stays due, so a crash or a busy session cannot silently lose it; another
    // tick may dispatch again and the run claim rejects a duplicate.
    await host.call("goals.setNextDue", { sessionId, nextDueAt: null });
  }

  return {
    async tick(): Promise<void> {
      if (options.isQuitting()) return;
      const host = options.getHost();
      if (!host) return;
      if (options.startDeferredContinuation) {
        const { runs } = await host.call<{ runs: Array<{ sessionId: string; runId: string; expectedRevision: number }> }>("modes.due");
        for (const { sessionId, runId, expectedRevision } of runs) {
          if (options.isQuitting() || options.getHost() !== host) return;
          try {
            await options.startDeferredContinuation(sessionId, { runId, expectedRevision });
          } catch (error) {
            const code = errorCode(error);
            if (!RETRIABLE_ERRORS.has(code ?? "") && code !== "AGENT_BUSY" && code !== "MODE_CONTINUATION_SKIPPED") options.report(error);
          }
        }
      }
      const { goals } = await host.call<GoalDueResult>("goals.due");
      for (const goal of goals ?? []) {
        if (options.isQuitting() || options.getHost() !== host) return;
        if (inFlight.has(goal.sessionId)) continue;
        inFlight.add(goal.sessionId);
        try {
          await resume(host, goal.sessionId, goal.lastRunId);
        } catch (error) {
          options.report(error);
          if (RETRIABLE_ERRORS.has(errorCode(error) ?? "")) {
            // A retriable failure keeps the deadline and is backfilled to now
            // so an old deadline does not depend on the due-list threshold.
            await host
              .call("goals.setNextDue", { sessionId: goal.sessionId, nextDueAt: Date.now() })
              .catch(options.report);
          } else {
            // A permanent failure must leave the due list: every tick would
            // otherwise rediscover the same goal and report the same error.
            // Pausing it needs the revision this tick just read; if that CAS
            // loses, clearing the deadline is still enough to stop the loop.
            await host
              .call("goals.setStatus", {
                sessionId: goal.sessionId,
                status: "paused",
                expectedRevision: goal.revision,
              })
              .catch(async (statusError: unknown) => {
                options.report(statusError);
                await host
                  .call("goals.setNextDue", { sessionId: goal.sessionId, nextDueAt: null })
                  .catch(options.report);
              });
          }
        } finally {
          inFlight.delete(goal.sessionId);
        }
      }
    },
  };
}
