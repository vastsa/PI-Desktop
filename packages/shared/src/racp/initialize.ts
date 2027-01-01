import Type from "typebox";

import { RacpPermissionModeSchema } from "./core.js";

type Static<T extends Type.TSchema> = Type.Static<T>;

// ---------------------------------------------------------------------------
// Initialization (spec §3)
// ---------------------------------------------------------------------------

export const RacpClientCapabilitiesSchema = Type.Object({
  eventReplay: Type.Optional(Type.Boolean()),
  approvals: Type.Optional(Type.Boolean()),
  inputRequests: Type.Optional(Type.Boolean()),
  attachments: Type.Optional(Type.Boolean()),
  turnQueue: Type.Optional(Type.Boolean()),
  hostEvents: Type.Optional(Type.Boolean()),
  history: Type.Optional(Type.Boolean()),
  toolRelay: Type.Optional(Type.Boolean()),
  terminal: Type.Optional(Type.Boolean()),
});

export const RacpServerCapabilitiesSchema = Type.Object({
  eventReplay: Type.Boolean(),
  snapshot: Type.Boolean(),
  approvals: Type.Boolean(),
  inputRequests: Type.Boolean(),
  attachments: Type.Boolean(),
  serverRequests: Type.Boolean(),
  turnQueue: Type.Boolean(),
  hostEvents: Type.Boolean(),
  history: Type.Boolean(),
  remoteHostProfile: Type.Boolean(),
  toolRelay: Type.Boolean(),
  terminal: Type.Boolean(),
  workspaceTools: Type.Optional(Type.Boolean()),
  workspaceFiles: Type.Optional(Type.Boolean()),
  workspacePluginFiles: Type.Optional(Type.Boolean()),
  notifications: Type.Boolean(),
  bindings: Type.Array(Type.Union([Type.Literal("RACP-WS"), Type.Literal("RACP-HTTP"), Type.Literal("RACP-GRPC")])),
});
export type RacpServerCapabilities = Static<typeof RacpServerCapabilitiesSchema>;

export const RacpLimitsSchema = Type.Object({
  maxFrameBytes: Type.Integer({ minimum: 1 }),
  maxPromptBytes: Type.Integer({ minimum: 1 }),
  maxAttachmentBytes: Type.Integer({ minimum: 1 }),
  maxSubscriptionsPerConnection: Type.Integer({ minimum: 1 }),
  maxQueuedTurnsPerSession: Type.Integer({ minimum: 0 }),
  replayWindowEvents: Type.Integer({ minimum: 1 }),
  replayWindowMs: Type.Integer({ minimum: 1 }),
  maxConnectedClients: Type.Integer({ minimum: 1 }),
  terminalReplayRingBytes: Type.Integer({ minimum: 0 }),
  maxOpenTerminalsPerSession: Type.Integer({ minimum: 0 }),
});
export type RacpLimits = Static<typeof RacpLimitsSchema>;

/** Initial target limits from spec §12 and security §9. */
export const RACP_DEFAULT_LIMITS: RacpLimits = {
  maxFrameBytes: 1024 * 1024,
  maxPromptBytes: 256 * 1024,
  maxAttachmentBytes: 50 * 1024 * 1024,
  maxSubscriptionsPerConnection: 8,
  maxQueuedTurnsPerSession: 8,
  replayWindowEvents: 10_000,
  replayWindowMs: 24 * 60 * 60 * 1000,
  maxConnectedClients: 16,
  terminalReplayRingBytes: 128 * 1024,
  maxOpenTerminalsPerSession: 2,
};

export const RacpPolicySchema = Type.Object({
  remoteMaxPermissionMode: RacpPermissionModeSchema,
  applyCeilingToPairedDevices: Type.Boolean(),
  approvalLifetimeMs: Type.Integer({ minimum: 1 }),
});
export type RacpPolicy = Static<typeof RacpPolicySchema>;

/** Local approval lifetime: frozen decision 17, 120 seconds then deny. */
export const RACP_LOCAL_APPROVAL_LIFETIME_MS = 120_000;
/** Default lifetime while a remote subscriber is attached (D375). */
export const RACP_REMOTE_APPROVAL_LIFETIME_MS = 30 * 60 * 1000;

export const RACP_DEFAULT_POLICY: RacpPolicy = {
  remoteMaxPermissionMode: "ask",
  applyCeilingToPairedDevices: false,
  approvalLifetimeMs: RACP_REMOTE_APPROVAL_LIFETIME_MS,
};

export const RacpInitializeParamsSchema = Type.Object({
  protocolVersion: Type.String({ minLength: 1 }),
  client: Type.Object({ name: Type.String(), version: Type.String() }),
  bindings: Type.Array(Type.Union([Type.Literal("RACP-WS"), Type.Literal("RACP-HTTP"), Type.Literal("RACP-GRPC")])),
  capabilities: RacpClientCapabilitiesSchema,
  maxReceiveBytes: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type RacpInitializeParams = Static<typeof RacpInitializeParamsSchema>;

export const RacpHostKindSchema = Type.Union([Type.Literal("desktop"), Type.Literal("aiuo-host"), Type.Literal("pi-host")]);
export type RacpHostKind = Static<typeof RacpHostKindSchema>;

export const RacpInitializeResultSchema = Type.Object({
  protocolVersion: Type.String({ minLength: 1 }),
  server: Type.Object({
    name: Type.String(),
    version: Type.String(),
    /** Stable identity of this Host, minted once at first start (D448). */
    hostId: Type.Optional(Type.String({ minLength: 1 })),
    /** Absent on a 1.0 Host. For display only: clients decide from `operations`. */
    kind: Type.Optional(RacpHostKindSchema),
  }),
  /** Operations this Host can perform now; absent on a 1.0 Host (spec §3.1). */
  operations: Type.Optional(Type.Array(Type.String())),
  connectionId: Type.String({ minLength: 1 }),
  principal: Type.Object({
    subject: Type.String({ minLength: 1 }),
    roles: Type.Array(Type.Union([Type.Literal("viewer"), Type.Literal("controller"), Type.Literal("approver"), Type.Literal("owner")])),
  }),
  capabilities: RacpServerCapabilitiesSchema,
  limits: RacpLimitsSchema,
  policy: RacpPolicySchema,
});
export type RacpInitializeResult = Static<typeof RacpInitializeResultSchema>;

/**
 * Major/minor compatibility (spec §3): the same major is compatible, a
 * different major is `PROTOCOL_MISMATCH`.
 */
export function protocolVersionsCompatible(server: string, client: string): boolean {
  const major = (value: string) => value.split(".")[0];
  return major(server) === major(client) && /^\d+\.\d+$/.test(client);
}
