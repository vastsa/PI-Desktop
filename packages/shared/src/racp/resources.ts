/** Canonical resources (spec §5). */
import Type from "typebox";

import {
  RacpCursorSchema,
  RacpItemTypeSchema,
  RacpPermissionModeSchema,
  RacpPlanningStateSchema,
  RacpRequestContextSchema,
  RacpRoleSchema,
  RacpSessionModeSchema,
  RacpSessionStatusSchema,
  RacpTurnAdmissionSchema,
  RacpTurnStatusSchema,
} from "./core.js";

type Static<T extends Type.TSchema> = Type.Static<T>;

export const RacpSessionSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  title: Type.String(),
  projectId: Type.Optional(Type.String()),
  workspaceLabel: Type.Optional(Type.String()),
  mode: RacpSessionModeSchema,
  status: RacpSessionStatusSchema,
  planningState: RacpPlanningStateSchema,
  permissionMode: RacpPermissionModeSchema,
  activeTurnId: Type.Optional(Type.String()),
  queuedTurnIds: Type.Array(Type.String()),
  revision: Type.Integer({ minimum: 0 }),
  createdAt: Type.String(),
  updatedAt: Type.String(),
});
export type RacpSession = Static<typeof RacpSessionSchema>;

export const RacpRemoteErrorSchema = Type.Object({
  code: Type.String({ minLength: 1 }),
  message: Type.String(),
  retriable: Type.Boolean(),
  traceId: Type.String(),
  details: Type.Optional(Type.Unknown()),
});
export type RacpRemoteError = Static<typeof RacpRemoteErrorSchema>;

export const RacpTurnSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  sessionId: Type.String({ minLength: 1 }),
  status: RacpTurnStatusSchema,
  admission: RacpTurnAdmissionSchema,
  queuePosition: Type.Optional(Type.Integer({ minimum: 1 })),
  effectivePermissionMode: RacpPermissionModeSchema,
  idempotencyKey: Type.Optional(Type.String()),
  startedAt: Type.Optional(Type.String()),
  endedAt: Type.Optional(Type.String()),
  error: Type.Optional(RacpRemoteErrorSchema),
});
export type RacpTurn = Static<typeof RacpTurnSchema>;

export const RacpItemSummarySchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  turnId: Type.String({ minLength: 1 }),
  itemType: RacpItemTypeSchema,
  status: Type.Union([Type.Literal("streaming"), Type.Literal("completed")]),
  sequence: Type.Optional(Type.Integer({ minimum: 1 })),
  createdAt: Type.String(),
  parentToolCallId: Type.Optional(Type.String()),
  nestedParentToolCallId: Type.Optional(Type.String()),
  agentName: Type.Optional(Type.String()),
  content: Type.Unknown(),
});
export type RacpItemSummary = Static<typeof RacpItemSummarySchema>;

export const RACP_TOOL_APPROVAL_DECISIONS = ["allow-once", "allow-session", "deny"] as const;
export type RacpToolApprovalDecision = (typeof RACP_TOOL_APPROVAL_DECISIONS)[number];
export const RACP_CONTRACT_APPROVAL_DECISIONS = ["approve", "reject"] as const;
export type RacpContractApprovalDecision = (typeof RACP_CONTRACT_APPROVAL_DECISIONS)[number];
export const RacpApprovalDecisionSchema = Type.Union([
  Type.Literal("allow-once"),
  Type.Literal("allow-session"),
  Type.Literal("deny"),
  Type.Literal("approve"),
  Type.Literal("reject"),
]);
export type RacpApprovalDecision = RacpToolApprovalDecision | RacpContractApprovalDecision;

export const RACP_APPROVAL_KINDS = ["tool", "plan", "goal"] as const;
export type RacpApprovalKind = (typeof RACP_APPROVAL_KINDS)[number];

export const RacpApprovalRequestSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  sessionId: Type.String({ minLength: 1 }),
  turnId: Type.String({ minLength: 1 }),
  kind: Type.Union([Type.Literal("tool"), Type.Literal("plan"), Type.Literal("goal")]),
  summary: Type.String(),
  expiresAt: Type.String(),
  revision: Type.Integer({ minimum: 0 }),
  toolName: Type.Optional(Type.String()),
  risk: Type.Optional(Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")])),
  agentName: Type.Optional(Type.String()),
  parentToolCallId: Type.Optional(Type.String()),
  nestedParentToolCallId: Type.Optional(Type.String()),
  title: Type.Optional(Type.String()),
  question: Type.Optional(Type.String()),
  artifact: Type.Optional(
    Type.Object({
      relativePath: Type.String(),
      sha256: Type.String(),
      sizeBytes: Type.Integer({ minimum: 0 }),
    }),
  ),
  allowedDecisions: Type.Array(RacpApprovalDecisionSchema, { minItems: 1 }),
  allowedPermissionModes: Type.Optional(Type.Array(RacpPermissionModeSchema)),
});
export type RacpApprovalRequest = Static<typeof RacpApprovalRequestSchema>;

/** The decisions a request of each kind may offer (spec §5.5). */
export function allowedDecisionsAreCoherent(request: RacpApprovalRequest): boolean {
  const toolDecisions = new Set<string>(RACP_TOOL_APPROVAL_DECISIONS);
  const contractDecisions = new Set<string>(RACP_CONTRACT_APPROVAL_DECISIONS);
  if (request.kind === "tool") {
    return (
      request.allowedDecisions.every((decision) => toolDecisions.has(decision)) &&
      request.allowedPermissionModes === undefined
    );
  }
  return (
    request.allowedDecisions.every((decision) => contractDecisions.has(decision)) &&
    Array.isArray(request.allowedPermissionModes) &&
    request.allowedPermissionModes.length > 0
  );
}

export const RacpApprovalResponseSchema = Type.Object({
  approvalId: Type.String({ minLength: 1 }),
  decision: RacpApprovalDecisionSchema,
  permissionMode: Type.Optional(RacpPermissionModeSchema),
  context: RacpRequestContextSchema,
});
export type RacpApprovalResponse = Static<typeof RacpApprovalResponseSchema>;

export const RacpApprovalResultSchema = Type.Object({
  approvalId: Type.String({ minLength: 1 }),
  status: Type.Union([Type.Literal("resolved"), Type.Literal("expired"), Type.Literal("canceled")]),
  decision: Type.Optional(RacpApprovalDecisionSchema),
  permissionMode: Type.Optional(RacpPermissionModeSchema),
  alreadyResolved: Type.Boolean(),
  revision: Type.Integer({ minimum: 0 }),
});
export type RacpApprovalResult = Static<typeof RacpApprovalResultSchema>;

export const RacpInputRequestSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  sessionId: Type.String({ minLength: 1 }),
  turnId: Type.String({ minLength: 1 }),
  expiresAt: Type.String(),
  agentName: Type.Optional(Type.String()),
  parentToolCallId: Type.Optional(Type.String()),
  nestedParentToolCallId: Type.Optional(Type.String()),
  questions: Type.Array(
    Type.Object({
      id: Type.String({ minLength: 1 }),
      question: Type.String(),
      options: Type.Array(Type.String()),
      multiSelect: Type.Boolean(),
    }),
    { minItems: 1 },
  ),
});
export type RacpInputRequest = Static<typeof RacpInputRequestSchema>;

export const RacpInputResponseSchema = Type.Object({
  inputId: Type.String({ minLength: 1 }),
  /** `null` skips a question, matching the local `AskToolResolution`. */
  answers: Type.Array(Type.Union([Type.Array(Type.String()), Type.Null()])),
  context: RacpRequestContextSchema,
});
export type RacpInputResponse = Static<typeof RacpInputResponseSchema>;

export const RacpAttachmentSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  /** Absent for a file the Host itself takes in, such as a plugin package. */
  sessionId: Type.Optional(Type.String({ minLength: 1 })),
  name: Type.String(),
  mimeType: Type.String(),
  sizeBytes: Type.Integer({ minimum: 0 }),
  sha256: Type.String({ minLength: 64, maxLength: 64 }),
  status: Type.Union([Type.Literal("pending"), Type.Literal("ready"), Type.Literal("expired"), Type.Literal("rejected")]),
  expiresAt: Type.String(),
});
export type RacpAttachment = Static<typeof RacpAttachmentSchema>;

/** One device that may control this Host. */
export const RacpDeviceSchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  label: Type.String(),
  kind: Type.Union([Type.Literal("browser"), Type.Literal("app"), Type.Literal("desktop")]),
  roles: Type.Array(RacpRoleSchema),
  lastSeenAt: Type.String(),
  /** The device that made this request. */
  current: Type.Boolean(),
});
export type RacpDevice = Static<typeof RacpDeviceSchema>;

export const RacpHostSummarySchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  label: Type.String(),
  status: Type.Union([Type.Literal("online"), Type.Literal("offline")]),
  lastSeenAt: Type.String(),
  protocolVersion: Type.String(),
});
export type RacpHostSummary = Static<typeof RacpHostSummarySchema>;

export const RacpProjectSummarySchema = Type.Object({
  id: Type.String({ minLength: 1 }),
  label: Type.String(),
  archived: Type.Boolean(),
});
export type RacpProjectSummary = Static<typeof RacpProjectSummarySchema>;

export const RacpSessionSnapshotSchema = Type.Object({
  session: RacpSessionSchema,
  activeTurn: Type.Optional(RacpTurnSchema),
  queuedTurns: Type.Array(RacpTurnSchema),
  items: Type.Array(RacpItemSummarySchema),
  activeItems: Type.Array(RacpItemSummarySchema),
  pendingApprovals: Type.Array(RacpApprovalRequestSchema),
  pendingInputs: Type.Array(RacpInputRequestSchema),
  hasMoreHistory: Type.Boolean(),
  cursor: RacpCursorSchema,
  revision: Type.Integer({ minimum: 0 }),
  generatedAt: Type.String(),
});
export type RacpSessionSnapshot = Static<typeof RacpSessionSnapshotSchema>;
