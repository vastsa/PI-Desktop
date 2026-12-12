/**
 * Due autonomous goals (issue #1995 layer 2).
 *
 * host-core owns the goal, its deadline and the run state machine. This module
 * only turns the Host's due list into a continuation turn through the existing
 * mode-run admission, so the scheduled runner's single 30 s tick owns it and no
 * second timer exists. The deadline is cleared only after the dispatch has
 * succeeded: a crash before then leaves the goal due for another tick, while a
 * repeated dispatch is rejected by the run claim. A goal whose run a Stop
 * closed for good has that run restored first, so every goal the due list
 * returns is one a run can carry.
 */
import type { GoalDueResult, ModeRunResult } from "@pi-desktop/shared";
import type { GoalRestoreHook } from "./goal-recovery";

/** Model-facing content of a Host-started resumption; the stage brief carries the rest. */
export const GOAL_RESUME_CONTENT =
  "The goal's waiting period is over. Continue the objective from the goal artifact and the stage brief.";

/** The builtin Goal mode id; only its runs are resumed. */
const GOAL_MODE_ID = "goal";

/**
 * Failures that another tick may fix: the session, not the goal, is in the
 * way. `AGENT_BUSY` belongs here because the Agent Host raises it while a user
 * turn or a queued prompt still holds the session; the goal must not be
 * paused for a second, it waits for the next tick.
 */
const RETRIABLE_ERRORS = new Set([
  "MODE_CLAIM_REJECTED",
  "MODE_REVISION_CONFLICT",
  "MODE_RUN_ACTIVE",
  "AGENT_BUSY",
  "HOST_UNAVAILABLE",
  "AGENT_UNAVAILABLE",
]);

/**
 * Failures that no later tick can fix: the Host closed or cannot open the run
 * at all, so retrying would rediscover the same refusal forever.
 */
const PERMANENT_ERRORS = new Set(["MODE_RUN_CLOSED", "MODE_RUN_NOT_FOUND"]);

/**
 * Consecutive failures of one goal before an unrecognised error is treated as
 * permanent. The Agent Host refuses operations with codes this module never
 * enumerates — an admission refusal, a rejected prompt — and those are often
 * transient: a goal that was paused for one of them lost work the user could
 * not recover. An unknown code therefore stays retriable for a bounded number
 * of attempts, which still ends a genuine deadlock.
 */
const UNKNOWN_ERROR_ATTEMPTS = 3;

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
  /**
   * Restores the run a due goal lost when its session was stopped. Without it
   * a goal that lost its run is left for the user.
   */
  restore?: GoalRestoreHook;
  report: (error: unknown) => void;
  isQuitting: () => boolean;
}): GoalResumptions {
  const inFlight = new Set<string>();
  /**
   * Consecutive failures per session. Only a successful resumption clears it,
   * so an unknown error gets its bounded set of attempts and nothing more.
   */
  const failures = new Map<string, number>();

  async function resume(host: Host, sessionId: string): Promise<void> {
    const { run } = await host.call<ModeRunResult>("modes.get", { sessionId });
    if (!run || run.modeId !== GOAL_MODE_ID) {
      // A Stop closes the run for good while the goal survives it, so a due
      // goal that lost its run is restored before it can be continued. An open
      // run of another mode is not that case and stays the user's.
      if (run || !options.restore) {
        throw failure("MODE_RUN_NOT_FOUND", "the session has no open goal run");
      }
      const restored = await options.restore({ sessionId });
      if (restored.dispatched) {
        // The restored run is already working the goal: the deadline is spent.
        // A failed clear is bookkeeping and keeps the deadline, exactly as the
        // dispatch path below does.
        await host
          .call("goals.setNextDue", { sessionId, nextDueAt: null })
          .catch(options.report);
        return;
      }
      // A retriable failure keeps the deadline so the next tick may restore
      // again; a permanent one leaves the due list through the catch below.
      throw failure(
        restored.retriable ? "AGENT_BUSY" : "MODE_RUN_NOT_FOUND",
        restored.reason ?? "the goal run could not be restored",
      );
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
    // The dispatch worked, so the deadline is spent — unless clearing it fails.
    // That failure is bookkeeping, not a failed resumption: it is reported and
    // the deadline stays, so a later tick may dispatch again and the run claim
    // rejects a duplicate. A goal that is already working is never paused for it.
    await host
      .call("goals.setNextDue", { sessionId, nextDueAt: null })
      .catch(options.report);
  }

  return {
    async tick(): Promise<void> {
      if (options.isQuitting()) return;
      const host = options.getHost();
      if (!host) return;
      const { goals } = await host.call<GoalDueResult>("goals.due");
      for (const goal of goals ?? []) {
        if (options.isQuitting() || options.getHost() !== host) return;
        if (inFlight.has(goal.sessionId)) continue;
        inFlight.add(goal.sessionId);
        try {
          await resume(host, goal.sessionId);
          failures.delete(goal.sessionId);
        } catch (error) {
          options.report(error);
          const code = errorCode(error) ?? "";
          const attempts = (failures.get(goal.sessionId) ?? 0) + 1;
          failures.set(goal.sessionId, attempts);
          if (RETRIABLE_ERRORS.has(code) || (!PERMANENT_ERRORS.has(code) && attempts < UNKNOWN_ERROR_ATTEMPTS)) {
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
