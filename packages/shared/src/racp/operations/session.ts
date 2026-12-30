import Type from "typebox";

import { RACP_CHUNK_BYTES, RacpCursorSchema, RacpPermissionModeSchema, RacpRequestContextSchema, RacpRoleSchema, RacpSessionModeSchema } from "../core.js";
import {
  RacpApprovalResponseSchema,
  RacpApprovalResultSchema,
  RacpAttachmentSchema,
  RacpInputResponseSchema,
  RacpItemSummarySchema,
  RacpSessionSchema,
  RacpSessionSnapshotSchema,
  RacpTurnSchema,
} from "../resources.js";
import { EmptyParams, Id, OkResult, SessionIdParams, strict, typed } from "./common.js";
import { defineOperation } from "./define.js";

const SessionResult = Type.Object({ session: RacpSessionSchema });
const TurnResult = Type.Object({ turn: RacpTurnSchema });
const TurnIdParams = Type.Object({ turnId: Id });
const configuration = {
  mode: Type.Optional(RacpSessionModeSchema),
  providerId: Type.Optional(Type.String()),
  modelId: Type.Optional(Type.String()),
  thinkingLevel: Type.Optional(Type.String()),
  permissionMode: Type.Optional(RacpPermissionModeSchema),
};

export const sessionOperations = {
  "session/list": defineOperation({
    role: "viewer", idempotency: "none", params: EmptyParams, result: Type.Object({ sessions: Type.Array(RacpSessionSchema) }),
  }),
  "session/get": defineOperation({ role: "viewer", idempotency: "none", params: SessionIdParams, result: SessionResult }),
  "session/create": defineOperation({
    role: "controller", idempotency: "key",
    params: Type.Object({ title: Type.Optional(Type.String()), projectId: Type.Optional(Type.String()), ...configuration }, strict),
    result: SessionResult,
  }),
  "session/attach": defineOperation({
    role: "viewer", idempotency: "none",
    params: Type.Object({
      sessionId: Id,
      role: Type.Optional(RacpRoleSchema),
      after: Type.Optional(RacpCursorSchema),
      includeSnapshot: Type.Optional(Type.Boolean()),
    }),
    result: Type.Object({
      session: RacpSessionSchema,
      role: RacpRoleSchema,
      replayComplete: Type.Boolean(),
      resyncReason: Type.Optional(Type.Union([Type.Literal("epoch"), Type.Literal("evicted"), Type.Literal("ahead")])),
      snapshot: Type.Optional(RacpSessionSnapshotSchema),
    }),
  }),
  "session/history": defineOperation({
    role: "viewer", idempotency: "none",
    params: Type.Object({
      sessionId: Id, beforeItemId: Type.Optional(Type.String()), limit: Type.Optional(Type.Integer({ minimum: 1 })),
    }),
    result: Type.Object({ items: Type.Array(RacpItemSummarySchema), hasMore: Type.Boolean(), revision: Type.Integer({ minimum: 0 }) }),
  }),
  "session/configure": defineOperation({
    role: "controller", idempotency: "natural",
    params: Type.Object({ sessionId: Id, ...configuration }, strict), result: SessionResult,
  }),
  "session/fork": defineOperation({
    role: "controller", idempotency: "key",
    params: Type.Object({ sessionId: Id, title: Type.Optional(Type.String()), throughMessageId: Type.Optional(Type.String()) }),
    result: SessionResult,
  }),
  "session/rename": defineOperation({
    role: "controller", idempotency: "natural", params: Type.Object({ sessionId: Id, title: Id }), result: OkResult,
  }),
  /** The Host's own deterministic first-prompt title; never a controller choice. */
  "session/deriveTitle": defineOperation({
    role: "controller", idempotency: "natural", params: Type.Object({ sessionId: Id, title: Id }),
    result: Type.Object({ updated: Type.Boolean() }),
  }),
  "session/delete": defineOperation({ role: "owner", idempotency: "natural", params: SessionIdParams, result: OkResult }),
  "session/compact": defineOperation({
    role: "controller", idempotency: "key", params: SessionIdParams, result: Type.Object({ accepted: Type.Boolean() }),
  }),
  "session/archive": defineOperation({ role: "controller", idempotency: "natural", params: SessionIdParams, result: OkResult }),
  /** Revokes a paired device; the 1.0 name of `device/revoke`. */
  "session/revoke": defineOperation({
    role: "owner", idempotency: "natural", params: Type.Object({ deviceId: Id }), result: Type.Object({ revoked: Type.Boolean() }),
  }),
};

export const turnOperations = {
  /** Deduplicated by Agent Host admission rather than the server ledger (spec §7.3). */
  "turn/start": defineOperation({
    role: "controller", idempotency: "natural",
    params: Type.Object({
      sessionId: Id,
      idempotencyKey: Type.Optional(Id),
      admission: Type.Optional(Type.Union([Type.Literal("reject_if_busy"), Type.Literal("queue")])),
      input: Type.Object({
        text: Type.String(),
        /** Ids of ready attachments of this session. */
        attachments: Type.Optional(Type.Array(Id, { maxItems: 20 })),
        sessionMessageId: Type.Optional(Type.String()),
        /** Client-chosen id for the durable user row (D288). */
        messageId: Type.Optional(Type.String()),
        /** Makes the text a Goal the agent works on over many turns; refused while the session has another task. */
        startGoal: Type.Optional(Type.Boolean()),
      }),
      context: RacpRequestContextSchema,
    }),
    result: Type.Object({
      accepted: Type.Literal(true),
      turn: RacpTurnSchema,
      cursor: RacpCursorSchema,
      promotion: Type.Optional(Type.Literal("degraded")),
    }),
  }),
  /** Adds a message to the running turn. The transcript event names its row. */
  "turn/steer": defineOperation({
    role: "controller", idempotency: "key",
    params: Type.Object({
      turnId: Id,
      input: Type.Object({ text: Type.String(), attachments: Type.Optional(Type.Array(Id, { maxItems: 20 })) }),
    }),
    result: TurnResult,
  }),
  "turn/get": defineOperation({ role: "viewer", idempotency: "none", params: TurnIdParams, result: TurnResult }),
  "turn/stop": defineOperation({ role: "controller", idempotency: "natural", params: TurnIdParams, result: TurnResult }),
  "turn/interrupt": defineOperation({ role: "controller", idempotency: "natural", params: TurnIdParams, result: TurnResult }),
  "turn/cancel": defineOperation({ role: "controller", idempotency: "natural", params: TurnIdParams, result: TurnResult }),
  "turn/prioritize": defineOperation({ role: "controller", idempotency: "natural", params: TurnIdParams, result: TurnResult }),
  "approval/respond": defineOperation({
    role: "approver", idempotency: "natural", params: RacpApprovalResponseSchema, result: RacpApprovalResultSchema,
  }),
  "input/respond": defineOperation({
    role: "controller", idempotency: "natural", params: RacpInputResponseSchema, result: typed<unknown>(),
  }),
  /** For a turn in `sessionId`. Without one, `owner` only: a file for an operation such as `skill/import`. */
  "attachment/create": defineOperation({
    role: "controller", idempotency: "key",
    params: Type.Object({
      sessionId: Type.Optional(Id), name: Id, mimeType: Id, sizeBytes: Type.Integer({ minimum: 0 }),
      sha256: Type.String({ pattern: "^[0-9a-fA-F]{64}$" }),
    }),
    result: Type.Object({ attachment: RacpAttachmentSchema }),
  }),
  /** Ordered base64 chunks; repeating an accepted chunk is a no-op (spec §10). */
  "attachment/append": defineOperation({
    role: "controller", idempotency: "none",
    params: Type.Object({
      attachmentId: Id, offset: Type.Integer({ minimum: 0 }),
      data: Type.String({ minLength: 1, maxLength: Math.ceil(RACP_CHUNK_BYTES / 3) * 4 }),
    }),
    result: Type.Object({ receivedBytes: Type.Integer({ minimum: 0 }) }),
  }),
  "attachment/complete": defineOperation({
    role: "controller", idempotency: "natural", params: Type.Object({ attachmentId: Id }),
    result: Type.Object({ attachment: RacpAttachmentSchema }),
  }),
  /** Part of a stored attachment, by the content address its transcript entry carries. */
  "blob/read": defineOperation({
    role: "viewer", idempotency: "none",
    params: Type.Object({
      ref: Id, offset: Type.Integer({ minimum: 0 }), length: Type.Integer({ minimum: 1, maximum: RACP_CHUNK_BYTES }),
    }),
    result: Type.Object({ data: Type.String(), sizeBytes: Type.Integer({ minimum: 0 }), eof: Type.Boolean() }),
  }),
  "tools/advertise": defineOperation({
    role: "owner", idempotency: "natural", params: Type.Object({ sessionId: Id, tools: Type.Array(Type.Unknown()) }), result: OkResult,
  }),
};
