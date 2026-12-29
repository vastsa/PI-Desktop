import type {
  BuiltinMode,
  AgentPromptAttachment,
  AskToolResolution,
  VoiceOrigin,
  RacpItemSummary,
  RacpPermissionMode,
  RacpPlanningState,
  RacpRole,
} from "@pi-desktop/shared";

/** Who is calling. The local desktop uses an `owner` principal with `pairedDevice`. */
export type Principal = {
  subject: string;
  roles: RacpRole[];
  /** The SSH-paired desktop device, exempt from the remote ceiling by default. */
  pairedDevice?: boolean;
  /** The Host's own user interface; never bound by the remote ceiling. */
  local?: boolean;
  /** Set when Host policy lets approvers use the session's own mode. */
  approverOverride?: boolean;
  connectionId?: string;
};

export interface Clock {
  now(): number;
}

export interface IdSource {
  next(prefix: string): string;
}

/** Rust host-core over the existing stdio JSON-RPC, as seen from the module. */
export interface HostRpcPort {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

/**
 * Origin of a Host-started mode run turn (ADR mode-definitions). Carried under a
 * Symbol key so JSON, structured clone and RACP clients can never set it; only
 * in-process Electron Main code that holds the symbol can.
 */
export const TRUSTED_MODE_ORIGIN: unique symbol = Symbol("pi-desktop.modeOrigin");
export type TrustedModeOrigin = "host" | "approval";
/** Main-only identity: serialized input cannot request an automatic turn. */
export const TRUSTED_BACKGROUND_CONTINUATION: unique symbol = Symbol("pi-desktop.backgroundContinuation");
export type TrustedBackgroundContinuation =
  | { kind?: "bash"; id: string; ids?: string[]; host: object; sourceTurnId?: string; requestId?: string }
  | {
      kind: "subagent";
      id: string;
      ids: string[];
      deliveries: import("@pi-desktop/shared").SubagentDeliveryItem[];
      host: object;
    };

/** Only in-process Composer submissions can carry explicit session targets. */
export const COMPOSER_REFERENCES: unique symbol = Symbol("pi-desktop.composerReferences");
export type ComposerReferences = { [COMPOSER_REFERENCES]?: readonly string[] };

export type TurnStartRequest = ComposerReferences & {
  /** A promoted row opening its own turn shares the steering quiet window. */
  immediateSend?: boolean;
  [TRUSTED_MODE_ORIGIN]?: TrustedModeOrigin;
  [TRUSTED_BACKGROUND_CONTINUATION]?: TrustedBackgroundContinuation;
  sessionId: string;
  content: string;
  startGoal?: boolean;
  sessionMessageId?: string;
  /** Client-chosen id for the durable user row (D288); the runtime mints one otherwise. */
  userMessageId?: string;
  voiceOrigin?: VoiceOrigin;
  attachments?: AgentPromptAttachment[];
  effectivePermissionMode: RacpPermissionMode;
  /**
   * Ceiling the Host must enforce on every tool decision of this turn
   * (spec §7.3). Present exactly when the admitting principal is bound by
   * the remote ceiling; a runtime that cannot enforce it must refuse the turn.
   */
  permissionCeiling?: RacpPermissionMode;
  idempotencyKey?: string;
  principal: Principal;
};

/**
 * One more user message for a turn that is already running (`send now` keeps
 * promoted messages adjacent, ADR 0265).
 */
export type TurnSteerRequest = ComposerReferences & {
  sessionId: string;
  /** The runtime id of the running turn that must receive the input. */
  turnId: string;
  /** Stable queue-entry identity for retries after an ambiguous RPC result. */
  deliveryId?: string;
  content: string;
  sessionMessageId?: string;
  userMessageId?: string;
  voiceOrigin?: VoiceOrigin;
  attachments?: AgentPromptAttachment[];
  principal: Principal;
};

/** The pi runtime as the module drives it. Electron Main adapts its prompt,
 * stop, abort, and asktool paths to this port; nothing here knows about IPC. */
export interface RuntimePort {
  /** Inject one more user message into a running turn. Optional: a runtime that
   * cannot steer delivers a promoted block as consecutive turns instead. */
  steer?(request: TurnSteerRequest): Promise<{ accepted: boolean }>;
  prompt(request: TurnStartRequest): Promise<{ turnId: string }>;
  stop(sessionId: string): Promise<{ requested: boolean }>;
  abort(sessionId: string, turnId?: string): Promise<void>;
  respondInput(resolution: AskToolResolution): Promise<void>;
  /** Runtime-side busy state the event stream cannot see, e.g. a manual
   * compaction; a busy session queues instead of starting. */
  isBusy?(sessionId: string): boolean;
  isWaitingForResults?(sessionId: string): boolean;
}

export type QueuedTurnRecord = {
  id: string;
  sessionId: string;
  principalSubject: string;
  content: string;
  startGoal?: boolean;
  sessionMessageId?: string;
  /** Client-chosen id for the durable user row (D288). */
  userMessageId?: string;
  /** Restored promoted rows whose old delivery ID cannot be recovered. */
  deliveryUncertain?: boolean;
  /** True once steering started and was not definitively refused; false when
   * this row has never been handed to steering. Absent on rows restored from
   * schemas before v41, whose promotion history keeps the conservative rule. */
  steerAttempted?: boolean;
  /** Server-minted transcript message id for a promoted steering delivery. */
  steeringMessageId?: string;
  voiceOrigin?: VoiceOrigin;
  attachments?: AgentPromptAttachment[];
  effectivePermissionMode: RacpPermissionMode;
  /** The admitting principal's ceiling, carried until the turn starts. */
  permissionCeiling?: RacpPermissionMode;
  idempotencyKey?: string;
  /** Stable hash of the input, so a reused key with different input is a conflict. */
  inputHash: string;
  /** Set only for promoted entries; the delivery order puts them first, in
   * ascending priority (click order), then the rest in arrival order. */
  priority?: number;
  createdAt: number;
};

/** Direction of one queue reorder step. */
export type QueueReorderDirection = "up" | "down";

/** Durable queue storage. The first implementation is in memory; host-core
 * persists the same records under its own ADR (D375). */
export interface QueueStore {
  /** host-core removes a ledger entry atomically with its turn claim. */
  readonly claimRemovesDelivery?: true;
  listAll(sessionId?: string): Promise<QueuedTurnRecord[]>;
  push(record: QueuedTurnRecord): Promise<QueuedTurnRecord | void>;
  remove(id: string): Promise<boolean>;
  /** Promote one entry to the end of its session's priority block ("send now").
   * Returns the persisted server-minted steering message id. */
  prioritize?(id: string): Promise<{ steeringMessageId?: string } | void>;
  /** Swap one entry with its adjacent non-prioritized neighbour; `false` when
   * nothing moved. */
  reorder?(id: string, direction: QueueReorderDirection): Promise<boolean>;
  /** Persist whether a steering attempt has started for a promoted entry. */
  markSteering?(id: string, attempted: boolean): Promise<void>;
}

export type SessionSummary = {
  id: string;
  title: string;
  projectId?: string;
  workspaceLabel?: string;
  /** Private session-root identity used only for final local admission checks. */
  workspaceIdentity?: string | null;
  mode: BuiltinMode;
  permissionMode: RacpPermissionMode;
  planningState?: RacpPlanningState;
  createdAt: string;
  updatedAt: string;
};

/** Session metadata and transcript pages, adapted from host `session.get`. */
export interface SessionPort {
  get(sessionId: string): Promise<SessionSummary | null>;
  containsMessage(sessionId: string, messageId: string): Promise<boolean>;
  history(
    sessionId: string,
    options: { limit: number; beforeItemId?: string },
  ): Promise<{ items: RacpItemSummary[]; hasMore: boolean }>;
}

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }
}

export class RandomIds implements IdSource {
  next(prefix: string): string {
    const random = Math.random().toString(36).slice(2, 12);
    return `${prefix}_${Date.now().toString(36)}${random}`;
  }
}

export class MemoryQueueStore implements QueueStore {
  private readonly records = new Map<string, QueuedTurnRecord>();

  /** Delivery order: promoted entries first in click order, then by arrival. */
  async listAll(sessionId?: string): Promise<QueuedTurnRecord[]> {
    const records = [...this.records.values()].filter((record) => !sessionId || record.sessionId === sessionId);
    const promoted = records
      .filter((record): record is QueuedTurnRecord & { priority: number } => record.priority !== undefined)
      .sort((a, b) => a.priority - b.priority);
    const rest = records
      .filter((record) => record.priority === undefined)
      .sort((a, b) => a.createdAt - b.createdAt);
    return [...promoted, ...rest];
  }

  async push(record: QueuedTurnRecord): Promise<void> {
    this.records.set(record.id, record);
  }

  async remove(id: string): Promise<boolean> {
    return this.records.delete(id);
  }

  async markSteering(id: string, attempted: boolean): Promise<void> {
    const record = this.records.get(id);
    if (record) record.steerAttempted = attempted;
  }
}
