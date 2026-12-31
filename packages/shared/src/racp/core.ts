import Type from "typebox";

import { BUILTIN_MODE_IDS } from "../types/common.js";

type Static<T extends Type.TSchema> = Type.Static<T>;

// ---------------------------------------------------------------------------
// Versions, bindings, roles
// ---------------------------------------------------------------------------

export const RACP_PROTOCOL_VERSION = "1.1" as const;

export const RACP_BINDINGS = ["RACP-WS", "RACP-HTTP", "RACP-GRPC"] as const;
export type RacpBinding = (typeof RACP_BINDINGS)[number];

/** Bindings a v1 Host may advertise. HTTP and gRPC stay in the enum so the
 * contract does not drift while their milestones are unscheduled. */
export const RACP_SHIPPED_BINDINGS: readonly RacpBinding[] = ["RACP-WS"];

/** Raw bytes in one attachment or blob chunk; base64 of it fits a frame. */
export const RACP_CHUNK_BYTES = 512 * 1024;

export const RACP_WS_SUBPROTOCOL = "pi-racp.v1.jsonrpc" as const;
/** The same frames inside a Noise channel, for installed apps. */
export const RACP_NOISE_SUBPROTOCOL = "pi-racp.v1.noise" as const;

export const RACP_ROLES = ["viewer", "controller", "approver", "owner"] as const;
export type RacpRole = (typeof RACP_ROLES)[number];
export const RacpRoleSchema = Type.Union([Type.Literal("viewer"), Type.Literal("controller"), Type.Literal("approver"), Type.Literal("owner")]);

// ---------------------------------------------------------------------------
// Primitive vocabularies
// ---------------------------------------------------------------------------


export const RACP_PERMISSION_MODES = ["ask", "accept-edits", "auto"] as const;
export type RacpPermissionMode = (typeof RACP_PERMISSION_MODES)[number];
export const RacpPermissionModeSchema = Type.Union([Type.Literal("ask"), Type.Literal("accept-edits"), Type.Literal("auto")]);

export const RACP_SESSION_MODES = BUILTIN_MODE_IDS;
export type RacpSessionMode = (typeof RACP_SESSION_MODES)[number];
export const RacpSessionModeSchema = Type.Union([Type.Literal("agent"), Type.Literal("ptc"), Type.Literal("plan"), Type.Literal("goal")]);

export const RACP_SESSION_STATUSES = [
  "idle",
  "running",
  "waiting_permission",
  "aborted",
  "error",
] as const;
export type RacpSessionStatus = (typeof RACP_SESSION_STATUSES)[number];
export const RacpSessionStatusSchema = Type.Union([Type.Literal("idle"), Type.Literal("running"), Type.Literal("waiting_permission"), Type.Literal("aborted"), Type.Literal("error")]);

export const RACP_PLANNING_STATES = ["inactive", "planning", "awaiting_approval"] as const;
export type RacpPlanningState = (typeof RACP_PLANNING_STATES)[number];
export const RacpPlanningStateSchema = Type.Union([Type.Literal("inactive"), Type.Literal("planning"), Type.Literal("awaiting_approval")]);

export const RACP_TURN_STATUSES = [
  "queued",
  "running",
  "waiting_approval",
  "waiting_input",
  "completed",
  "interrupted",
  "failed",
  "canceled",
] as const;
export type RacpTurnStatus = (typeof RACP_TURN_STATUSES)[number];
export const RacpTurnStatusSchema = Type.Union([Type.Literal("queued"), Type.Literal("running"), Type.Literal("waiting_approval"), Type.Literal("waiting_input"), Type.Literal("completed"), Type.Literal("interrupted"), Type.Literal("failed"), Type.Literal("canceled")]);

/** Statuses in which a turn still occupies the session. */
export const RACP_ACTIVE_TURN_STATUSES: readonly RacpTurnStatus[] = [
  "running",
  "waiting_approval",
  "waiting_input",
];

export const RACP_TURN_ADMISSIONS = ["reject_if_busy", "queue"] as const;
export type RacpTurnAdmission = (typeof RACP_TURN_ADMISSIONS)[number];
export const RacpTurnAdmissionSchema = Type.Union([Type.Literal("reject_if_busy"), Type.Literal("queue")]);

export const RACP_ITEM_TYPES = ["message", "tool", "compaction"] as const;
export type RacpItemType = (typeof RACP_ITEM_TYPES)[number];
export const RacpItemTypeSchema = Type.Union([Type.Literal("message"), Type.Literal("tool"), Type.Literal("compaction")]);

// ---------------------------------------------------------------------------
// Request context
// ---------------------------------------------------------------------------

export const RacpRequestContextSchema = Type.Object({
  requestId: Type.String({ minLength: 1 }),
  idempotencyKey: Type.Optional(Type.String({ minLength: 1 })),
  expectedRevision: Type.Optional(Type.Integer({ minimum: 0 })),
  traceparent: Type.Optional(Type.String()),
});
export type RacpRequestContext = Static<typeof RacpRequestContextSchema>;

// ---------------------------------------------------------------------------
// Cursors (spec §7.2, §11.2)
// ---------------------------------------------------------------------------

/** SSE `id` and `Last-Event-ID` form: `<epoch>:<sequence>`. */
export function formatRacpCursor(cursor: RacpCursor): string {
  return `${cursor.epoch}:${cursor.sequence}`;
}

export function parseRacpCursor(value: string): RacpCursor | null {
  const separator = value.lastIndexOf(":");
  if (separator <= 0) return null;
  const epoch = value.slice(0, separator);
  const sequenceText = value.slice(separator + 1);
  if (!/^\d+$/.test(sequenceText)) return null;
  const sequence = Number(sequenceText);
  if (!Number.isSafeInteger(sequence)) return null;
  return { epoch, sequence };
}

export const RacpCursorSchema = Type.Object({
  epoch: Type.String({ minLength: 1 }),
  sequence: Type.Integer({ minimum: 0 }),
});
export type RacpCursor = Static<typeof RacpCursorSchema>;
