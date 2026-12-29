import {
  RacpCursorSchema,
  RacpRequestContextSchema,
} from "./core.js";
import { RacpEventEnvelopeSchema } from "./events.js";
import { RacpInitializeParamsSchema, RacpInitializeResultSchema, RacpLimitsSchema, RacpPolicySchema } from "./initialize.js";
import {
  RacpApprovalRequestSchema,
  RacpApprovalResponseSchema,
  RacpApprovalResultSchema,
  RacpAttachmentSchema,
  RacpDeviceSchema,
  RacpHostSummarySchema,
  RacpInputRequestSchema,
  RacpInputResponseSchema,
  RacpItemSummarySchema,
  RacpProjectSummarySchema,
  RacpRemoteErrorSchema,
  RacpSessionSchema,
  RacpSessionSnapshotSchema,
  RacpTurnSchema,
} from "./resources.js";
import { WorkspacePluginFilesRequestSchema, WorkspacePluginFilesResultSchema } from "./workspace.js";

/** Named resource schemas; the generated fixture adds every operation. */
export const RACP_SCHEMAS = {
  WorkspacePluginFilesRequest: WorkspacePluginFilesRequestSchema,
  WorkspacePluginFilesResult: WorkspacePluginFilesResultSchema,
  RequestContext: RacpRequestContextSchema,
  Session: RacpSessionSchema,
  Turn: RacpTurnSchema,
  Cursor: RacpCursorSchema,
  EventEnvelope: RacpEventEnvelopeSchema,
  ItemSummary: RacpItemSummarySchema,
  SessionSnapshot: RacpSessionSnapshotSchema,
  ApprovalRequest: RacpApprovalRequestSchema,
  ApprovalResponse: RacpApprovalResponseSchema,
  ApprovalResult: RacpApprovalResultSchema,
  InputRequest: RacpInputRequestSchema,
  InputResponse: RacpInputResponseSchema,
  Attachment: RacpAttachmentSchema,
  Device: RacpDeviceSchema,
  HostSummary: RacpHostSummarySchema,
  ProjectSummary: RacpProjectSummarySchema,
  InitializeParams: RacpInitializeParamsSchema,
  InitializeResult: RacpInitializeResultSchema,
  RemoteError: RacpRemoteErrorSchema,
  Limits: RacpLimitsSchema,
  Policy: RacpPolicySchema,
} as const;
export type RacpSchemaName = keyof typeof RACP_SCHEMAS;
