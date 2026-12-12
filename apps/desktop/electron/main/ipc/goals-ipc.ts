/**
 * The session's durable autonomous goal (issue #1995).
 *
 * host-core owns the goal record, its status machine and its counters; this
 * module only checks the shape the renderer sent and forwards it to the
 * same-named `goals.*` Host method. The answer is the Host's wire value
 * unchanged, so the renderer parses exactly one shape.
 */
import {
  IPC,
  SESSION_GOAL_CLOSED_STATUSES,
  type GoalBudget,
  type GoalResult,
  type GoalSetStatusRequest,
  type GoalStartRequest,
  type GoalUpdateRequest,
  type SessionGoalStatus,
} from "@pi-desktop/shared";
import type { HostProcess } from "../host-process";
import { resumeGoalSession, type GoalRestoreHook } from "../runtime/goal-recovery";
import type { IpcRegistrar } from "./types";

export type GoalsIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  /**
   * Restores the run a resumed goal lost when its session was stopped; without
   * it, a goal whose run a Stop closed is only reported.
   */
  restore?: GoalRestoreHook;
  /** Reports a resume that could not be scheduled; never fails the resume. */
  report?: (message: string, data?: string) => void;
};

const STATUSES: readonly SessionGoalStatus[] = ["active", "paused", ...SESSION_GOAL_CLOSED_STATUSES];

function invalid(message: string): Error {
  return Object.assign(new Error(message), { errorCode: "INVALID_ARGUMENT" });
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw invalid("request is invalid");
  return value as Record<string, unknown>;
}

function sessionIdArg(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200) throw invalid("sessionId is invalid");
  return value;
}

/** The Host bounds the text; this only refuses a value that is not text at all. */
function textArg(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw invalid(`${name} is invalid`);
  return value;
}

function optionalTextArg(value: unknown, name: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") throw invalid(`${name} is invalid`);
  return value;
}

function revisionArg(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw invalid("expectedRevision is invalid");
  return value;
}

function budgetLimitArg(value: unknown, name: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid(`${name} is invalid`);
  return value;
}

function budgetArg(value: unknown): GoalBudget | undefined {
  if (value === undefined) return undefined;
  const budget = record(value);
  if (!("maxTurns" in budget) || !("maxTokens" in budget)) throw invalid("budget is invalid");
  return {
    maxTurns: budgetLimitArg(budget.maxTurns, "budget.maxTurns"),
    maxTokens: budgetLimitArg(budget.maxTokens, "budget.maxTokens"),
  };
}

/** `goals.start`: an objective, plus the optional acceptance and budget. */
export function goalStartArg(value: unknown): GoalStartRequest {
  const request = record(value);
  const acceptance = optionalTextArg(request.acceptance, "acceptance");
  const budget = budgetArg(request.budget);
  return {
    sessionId: sessionIdArg(request.sessionId),
    objective: textArg(request.objective, "objective"),
    ...(acceptance === undefined ? {} : { acceptance }),
    ...(budget === undefined ? {} : { budget }),
  };
}

/** `goals.update`: only the fields present are written; `null` clears one. */
export function goalUpdateArg(value: unknown): GoalUpdateRequest {
  const request = record(value);
  const update: GoalUpdateRequest = {
    sessionId: sessionIdArg(request.sessionId),
    expectedRevision: revisionArg(request.expectedRevision),
  };
  if (request.objective !== undefined) update.objective = textArg(request.objective, "objective");
  const acceptance = optionalTextArg(request.acceptance, "acceptance");
  if (acceptance !== undefined) update.acceptance = acceptance;
  for (const field of ["maxTurns", "maxTokens"] as const) {
    const limit = request[field];
    if (limit === undefined) continue;
    update[field] = budgetLimitArg(limit, field);
  }
  if (
    update.objective === undefined &&
    update.acceptance === undefined &&
    update.maxTurns === undefined &&
    update.maxTokens === undefined
  ) {
    throw invalid("nothing to update");
  }
  return update;
}

export function goalSetStatusArg(value: unknown): GoalSetStatusRequest {
  const request = record(value);
  if (!STATUSES.includes(request.status as SessionGoalStatus)) throw invalid("status is invalid");
  return {
    sessionId: sessionIdArg(request.sessionId),
    status: request.status as SessionGoalStatus,
    expectedRevision: revisionArg(request.expectedRevision),
  };
}

export function registerGoalsIpc({ registrar, getHost, restore, report }: GoalsIpcDependencies): void {
  const callHost = (method: string, params?: unknown) => {
    const host = getHost();
    if (!host) throw Object.assign(new Error("host unavailable"), { errorCode: "HOST_UNAVAILABLE" });
    return params === undefined ? host.call(method) : host.call(method, params);
  };

  registrar.handle(IPC.invoke.goalsGet, async (sessionId: unknown) =>
    callHost("goals.get", { sessionId: sessionIdArg(sessionId) }),
  );
  registrar.handle(IPC.invoke.goalsStart, async (value: unknown) => callHost("goals.start", goalStartArg(value)));
  registrar.handle(IPC.invoke.goalsUpdate, async (value: unknown) => callHost("goals.update", goalUpdateArg(value)));
  registrar.handle(IPC.invoke.goalsSetStatus, async (value: unknown) => {
    const request = goalSetStatusArg(value);
    const result = (await callHost("goals.setStatus", request)) as GoalResult;
    if (request.status === "active") {
      // Every status change clears the pending resumption, so a goal the user
      // lifts out of `paused` is active with no deadline anywhere; and a Stop
      // closed its run for good, so nothing carries it either. Give the goal a
      // run again, then arm the tick that continues it. The resume the user
      // asked for is already committed, so a failure here is only reported.
      const outcome = await resumeGoalSession({ getHost, restore }, {
        sessionId: request.sessionId,
        current: result.goal,
      }).catch((error: unknown) => ({ armed: false, restored: false, reason: String(error) }));
      if (!outcome.armed && outcome.reason) {
        report?.("the resumed goal was not scheduled", `${request.sessionId}: ${outcome.reason}`);
      }
    }
    return result;
  });
  registrar.handle(IPC.invoke.goalsClear, async (sessionId: unknown) =>
    callHost("goals.clear", { sessionId: sessionIdArg(sessionId) }),
  );
}
