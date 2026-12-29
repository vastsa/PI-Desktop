import Type from "typebox";

import { RacpCursorSchema, RacpRoleSchema } from "../core.js";
import { RacpEventScopeSchema } from "../events.js";
import { RacpInitializeParamsSchema, RacpInitializeResultSchema } from "../initialize.js";
import { RacpHostSummarySchema } from "../resources.js";
import { EmptyParams, Id, OkResult } from "./common.js";
import { defineOperation } from "./define.js";

export const connectionOperations = {
  "connection/initialize": defineOperation({
    role: "authenticated", idempotency: "none", params: RacpInitializeParamsSchema, result: RacpInitializeResultSchema,
  }),
  "connection/ping": defineOperation({
    role: "authenticated", idempotency: "none", params: EmptyParams,
    result: Type.Object({ ok: Type.Boolean(), serverTime: Type.String() }),
  }),
  /** Exchange a single-use pairing token for a device credential (security §3.4). */
  "connection/pair": defineOperation({
    role: "authenticated", idempotency: "none",
    params: Type.Object({ deviceLabel: Type.Optional(Type.String()) }),
    result: Type.Object({ deviceId: Id, deviceToken: Id, roles: Type.Array(RacpRoleSchema) }),
  }),
  /** Gateway deployments only; a Host answers `METHOD_NOT_FOUND`. */
  "host/list": defineOperation({
    role: "authenticated", idempotency: "none", params: EmptyParams,
    result: Type.Object({ hosts: Type.Array(RacpHostSummarySchema) }),
  }),
  "events/subscribe": defineOperation({
    role: "viewer", idempotency: "none",
    params: Type.Object({
      scope: RacpEventScopeSchema,
      sessionId: Type.Optional(Id),
      after: Type.Optional(RacpCursorSchema),
    }),
    result: Type.Object({
      subscriptionId: Id,
      scope: RacpEventScopeSchema,
      sessionId: Type.Optional(Type.String()),
      starting: RacpCursorSchema,
      replayComplete: Type.Boolean(),
      resyncReason: Type.Optional(Type.Union([Type.Literal("epoch"), Type.Literal("evicted"), Type.Literal("ahead")])),
    }),
  }),
  "events/unsubscribe": defineOperation({
    role: "viewer", idempotency: "natural", params: Type.Object({ subscriptionId: Id }),
    result: Type.Object({ removed: Type.Boolean() }),
  }),
  "events/ack": defineOperation({
    role: "viewer", idempotency: "natural",
    params: Type.Object({ subscriptionId: Id, sequence: Type.Integer({ minimum: 0 }) }), result: OkResult,
  }),
};
