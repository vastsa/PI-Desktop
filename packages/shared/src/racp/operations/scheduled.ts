import Type from "typebox";

import type { GlobalPermissionMode } from "../../types/permissions.js";
import type { ScheduledTask, ScheduledTaskRun, ScheduledTaskSchedule } from "../../types/platform.js";
import type { SessionSummary } from "../../types/sessions.js";
import type { ProjectRecord } from "../../types/workspace.js";
import { EmptyParams, Id, OkResult, strict, typed } from "./common.js";
import { defineOperation } from "./define.js";

const Text = Type.String({ maxLength: 8192 });
const nullable = <T extends Type.TSchema>(schema: T) => Type.Optional(Type.Union([schema, Type.Null()]));
const one = <T extends string>(...values: T[]) => Type.Unsafe<T>({ type: "string", enum: values });
const ById = Type.Object({ id: Id }, strict);

/** host-core validates the schedule and the target; `null` clears a choice. */
const fields = {
  title: Type.Optional(Text),
  cadence: Type.Optional(one<ScheduledTask["cadence"]>("manual", "hourly", "interval", "daily", "weekly")),
  enabled: Type.Optional(Type.Boolean()),
  schedule: nullable(Type.Unsafe<ScheduledTaskSchedule>({ type: "object" })),
  workspacePath: Type.Optional(Text),
  permissionMode: Type.Optional(one<GlobalPermissionMode>("ask", "accept-edits", "auto")),
  thinkingLevel: nullable(Type.Unsafe<NonNullable<ScheduledTask["thinkingLevel"]>>({ type: "string", maxLength: 64 })),
  sessionMode: Type.Optional(one<NonNullable<ScheduledTask["sessionMode"]>>("perRun", "reuse")),
  targetSessionId: nullable(Id),
  providerId: nullable(Id),
  modelId: nullable(Text),
};
const Prompt = Type.String({ minLength: 1, maxLength: 200_000 });

/** A conversation a task may continue, without its content or model. */
export type RacpScheduledSession = Pick<SessionSummary, "id" | "title" | "projectPath" | "mode" | "updatedAt">;

/**
 * Scheduled tasks, for the owner: a task runs later without anyone present and
 * may carry its own permission mode. Times are the Host's local time.
 */
export const scheduledOperations = {
  "scheduled/list": defineOperation({ role: "owner", idempotency: "none", params: EmptyParams, result: typed<{ tasks: ScheduledTask[] }>() }),
  "scheduled/create": defineOperation({
    role: "owner", idempotency: "key", params: Type.Object({ ...fields, prompt: Prompt }, strict), result: typed<{ task: ScheduledTask }>(),
  }),
  "scheduled/update": defineOperation({
    role: "owner", idempotency: "natural", params: Type.Object({ ...fields, id: Id, prompt: Type.Optional(Prompt) }, strict),
    result: typed<{ task: ScheduledTask }>(),
  }),
  "scheduled/delete": defineOperation({ role: "owner", idempotency: "natural", params: ById, result: OkResult }),
  /** Start a run now; it answers when the run is admitted. */
  "scheduled/execute": defineOperation({ role: "owner", idempotency: "key", params: ById, result: typed<{ sessionId: string }>() }),
  "scheduled/listRuns": defineOperation({
    role: "owner", idempotency: "none",
    params: Type.Object({
      taskId: Type.Optional(Id), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })), latestPerTask: Type.Optional(Type.Boolean()),
    }, strict),
    result: typed<{ runs: ScheduledTaskRun[] }>(),
  }),
  /** Projects and conversations an editor can offer. */
  "scheduled/targets": defineOperation({
    role: "owner", idempotency: "none", params: EmptyParams, result: typed<{ projects: ProjectRecord[]; sessions: RacpScheduledSession[] }>(),
  }),
};
