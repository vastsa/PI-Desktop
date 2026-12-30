import type {
  AgentEvent, AgentEventEnvelope, AgentPromptAttachment, AgentStatus, AskToolRequest,
  PlanningStateEvent, RacpApprovalRequest, RacpApprovalResponse, RacpApprovalResult,
  RacpCursor, RacpInputRequest, RacpInputResponse, RacpItemSummary, RacpItemType,
  RacpLimits, RacpOperation, RacpPermissionMode, RacpPolicy, RacpRequestContext,
  RacpRole, RacpSession, RacpSessionSnapshot, RacpTurn, RacpTurnAdmission,
  UiMessage, VoiceOrigin,
} from "@pi-desktop/shared";
import {
  RACP_DEFAULT_LIMITS,
  RACP_DEFAULT_POLICY,
  applyMessageUpdate,
  askToolOptionLabel,
  deltaStreamPayloadFits,
  racpKindForAgentEvent,
  rolesAllowOperation,
} from "@pi-desktop/shared";

import { ApprovalBroker, type ApprovalPort } from "./approvals.js";
import { racpError } from "./errors.js";
import { EventHub, type SubscribeParams, type SubscribeResult, type SubscriptionSink } from "./event-log.js";
import {
  COMPOSER_REFERENCES,
  type ComposerReferences,
  TRUSTED_MODE_ORIGIN,
  TRUSTED_BACKGROUND_CONTINUATION,
  type TrustedBackgroundContinuation,
  type TrustedModeOrigin,
  MemoryQueueStore,
  RandomIds,
  SystemClock,
  type Clock,
  type IdSource,
  type Principal,
  type QueueReorderDirection,
  type QueueStore,
  type QueuedTurnRecord,
  type RuntimePort,
  type TurnSteerRequest,
  type SessionPort,
  type SessionSummary,
} from "./ports.js";
import { turnPermissionPolicy } from "./turn-permissions.js";
import { hashInput, TurnQueue } from "./turn-queue.js";
export { hashInput } from "./turn-queue.js";
import { createSessionState, type SessionState } from "./session-state.js";
import { findActiveTurn, isActive, isTerminal, turnEventKindForStatus, type TurnRecord } from "./turn-state.js";
export type AgentHostOptions = {
  runtime: RuntimePort;
  sessions: SessionPort;
  approvals: ApprovalPort;
  queueStore?: QueueStore;
  clock?: Clock;
  ids?: IdSource;
  limits?: Partial<RacpLimits>;
  policy?: Partial<RacpPolicy>;
  /** Lifetime for approvals raised while no remote subscriber is attached. */
  localApprovalLifetimeMs?: number;
  /** Whether Host policy lets remote approvers grant `allow-session`. */
  allowRemoteSessionGrants?: boolean;
  /** Bound on the transcript page in a snapshot. */
  snapshotItems?: number;
  /** Optional Desktop outbox lookup, used to hold pending appends during restore. */
  hasPendingTranscriptMessage?: (sessionId: string, messageId: string) => Promise<boolean>;
  /** Called after any change to a session's queue, with the new entries. */
  onQueueChange?: (sessionId: string, entries: QueueEntryView[]) => void;
};

/** A queued turn together with the prompt it will send. */
export type QueueEntryView = {
  turn: RacpTurn;
  content: string;
  sessionMessageId?: string;
  userMessageId?: string;
  deliveryUncertain?: boolean;
  voiceOrigin?: VoiceOrigin;
  attachments?: AgentPromptAttachment[];
  /** Set only for promoted entries; entries are already in delivery order. */
  priority?: number;
};

type TranscriptMessageReservation = {
  messageId: string;
  release: () => void;
  retainForTurn: (turnId: string) => void;
};

type TranscriptMessageReservationRecord = {
  owner: "admission" | "runtime";
  turnId?: string;
  started: boolean;
  release: () => void;
};

export type StartTurnParams = ComposerReferences & {
  /** In-process only; a Host-started mode run continuation never queues. */
  [TRUSTED_MODE_ORIGIN]?: TrustedModeOrigin;
  [TRUSTED_BACKGROUND_CONTINUATION]?: TrustedBackgroundContinuation;
  sessionId: string;
  idempotencyKey?: string;
  /** Main-private identity captured when authorizing a Live work scope. */
  expectedWorkspaceIdentity?: string | null;
  admission?: RacpTurnAdmission;
  input: {
    text: string;
    startGoal?: boolean;
    attachments?: AgentPromptAttachment[];
    sessionMessageId?: string;
    /** Client-chosen id for the durable user row (D288). */
    userMessageId?: string;
    voiceOrigin?: VoiceOrigin;
  };
  context: RacpRequestContext;
};

export type EnqueueTurnAction =
  | "send-now"
  | (() => Promise<void>)
  | { sendNow?: boolean; onQueued?: () => Promise<void> };
export type StartTurnResult = {
  accepted: true;
  turn: RacpTurn;
  cursor: RacpCursor;
  /** The durable row is queued, but immediate promotion did not persist. */
  promotion?: "degraded";
};
export type AgentWorkSnapshot = {
  sessionId: string;
  mode: RacpSession["mode"];
  state: "idle" | "running" | "waiting-permission" | "waiting-input" | "finalizing";
  activeTurnId?: string;
  activeTurnStatus?: RacpTurn["status"];
  queue: Array<{ queueEntryId: string; position: number }>;
  revision: number;
};

export type AttachParams = {
  sessionId: string;
  role?: RacpRole;
  after?: RacpCursor;
  includeSnapshot?: boolean;
};

export type AttachResult = {
  session: RacpSession;
  role: RacpRole;
  replayComplete: boolean;
  resyncReason?: "epoch" | "evicted" | "ahead";
  snapshot?: RacpSessionSnapshot;
};

type IdempotencyEntry = {
  turnId: string;
  inputHash: string;
  sessionId: string;
  userMessageId?: string;
  voiceOrigin?: { callId: string; operationId: string };
};

const MAX_IDEMPOTENCY_ENTRIES = 2000;
const MAX_TURNS_PER_SESSION = 200;
const USER_MESSAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The headless Agent Host module (rollout R1, D374/D375). It owns session
 * and turn admission, the per-session turn queue, the approval broker, the
 * in-memory event log with epochs, and the snapshot builder, and it has no
 * Electron dependency. Desktop IPC, the local MCP control plane, RACP, and
 * the messaging integration are callers of this one object.
 */
export class AgentHost {
  readonly hub: EventHub;
  readonly queue: TurnQueue;
  readonly approvals: ApprovalBroker;
  readonly limits: RacpLimits;
  readonly policy: RacpPolicy;

  private readonly runtime: RuntimePort;
  private readonly sessions: SessionPort;
  private readonly clock: Clock;
  private readonly ids: IdSource;
  private readonly localApprovalLifetimeMs: number;
  private readonly allowRemoteSessionGrants: boolean;
  private readonly snapshotItems: number;
  private readonly hasPendingTranscriptMessage?: AgentHostOptions["hasPendingTranscriptMessage"];
  private readonly onQueueChange?: (sessionId: string, entries: QueueEntryView[]) => void;
  private readonly states = new Map<string, SessionState>();
  private readonly pendingQueueAttachments = new Set<string>();
  private readonly turnIndex = new Map<string, string>();
  private readonly runtimeAliases = new Map<string, string>();
  private readonly transcriptMessageReservations = new Map<string, TranscriptMessageReservationRecord>();
  private startPromise: Promise<void> | undefined;
  /** The dequeued turn whose runtime prompt acknowledgement is still pending. */
  private readonly startingQueuedTurns = new Map<string, TurnRecord>();
  private readonly idempotency = new Map<string, IdempotencyEntry>();
  private readonly draining = new Set<string>();
  /** A pass that arrived while one was running: the queue must be looked at again. */
  private readonly drainPending = new Set<string>();
  private readonly admissions = new Map<string, Promise<void>>();
  private readonly revokedSubjects = new Set<string>();

  constructor(options: AgentHostOptions) {
    this.runtime = options.runtime;
    this.sessions = options.sessions;
    this.clock = options.clock ?? new SystemClock();
    this.ids = options.ids ?? new RandomIds();
    this.limits = { ...RACP_DEFAULT_LIMITS, ...options.limits };
    this.policy = { ...RACP_DEFAULT_POLICY, ...options.policy };
    this.localApprovalLifetimeMs = options.localApprovalLifetimeMs ?? 120_000;
    this.allowRemoteSessionGrants = options.allowRemoteSessionGrants ?? false;
    this.snapshotItems = options.snapshotItems ?? 50;
    this.hasPendingTranscriptMessage = options.hasPendingTranscriptMessage;
    this.onQueueChange = options.onQueueChange;
    this.hub = new EventHub({ clock: this.clock, ids: this.ids, limits: this.limits });
    this.queue = new TurnQueue(options.queueStore ?? new MemoryQueueStore(), this.limits.maxQueuedTurnsPerSession);
    this.approvals = new ApprovalBroker(options.approvals, this.clock);
  }

  /** Restore persisted queue records; every restored session starts held. */
  start(): Promise<void> {
    if (!this.startPromise) {
      this.startPromise = this.queue.restore().then(() => {
        this.hub.startExpiring();
      }).catch((error: unknown) => {
        this.startPromise = undefined;
        throw error;
      });
    }
    return this.startPromise;
  }

  dispose(): void {
    this.hub.dispose();
    this.transcriptMessageReservations.clear();
    this.pendingQueueAttachments.clear();
  }

  /**
   * Release what the Host keeps for a deleted session: its event log and turn
   * records. Callers do this after the session is gone and its runtime disposed.
   */
  forgetSession(sessionId: string): void {
    this.hub.forget(sessionId);
    this.pendingQueueAttachments.delete(sessionId);
    const state = this.states.get(sessionId);
    if (!state) return;
    this.states.delete(sessionId);
    for (const turnId of state.turns.keys()) this.turnIndex.delete(turnId);
    for (const [runtimeTurnId, turnId] of this.runtimeAliases) {
      if (state.turns.has(turnId)) this.runtimeAliases.delete(runtimeTurnId);
    }
  }

  // -------------------------------------------------------------------------
  // Ingest from the runtime / Electron Main
  // -------------------------------------------------------------------------

  /**
   * Feed one normalized runtime event. `interrupted` says the Host recorded
   * the turn as aborted or stopped, so `agent_end` becomes `turn.interrupted`.
   */
  ingest(envelope: AgentEventEnvelope, meta: { interrupted?: boolean } = {}): void {
    const state = this.state(envelope.sessionId);
    const event = envelope.event;
    const turnId = envelope.turnId ? this.resolveTurnId(state, envelope.turnId) : state.activeTurnId;
    const mapping = racpKindForAgentEvent(event.type, { interrupted: meta.interrupted });
    const meta2 = {
      turnId,
      parentToolCallId: envelope.parentToolCallId,
      nestedParentToolCallId: envelope.nestedParentToolCallId,
      agentName: envelope.agentName,
    };

    switch (event.type) {
      case "agent_start": {
        const turn = this.ensureTurn(state, turnId ?? envelope.turnId ?? this.ids.next("turn"));
        turn.status = "running";
        turn.startedAt = turn.startedAt ?? new Date(envelope.ts).toISOString();
        state.activeTurnId = turn.id;
        state.status = "running";
        this.emit(state, mapping.kind, { event }, { ...meta2, turnId: turn.id });
        if (!envelope.parentToolCallId && !envelope.nestedParentToolCallId) {
          void this.retryPromotedDelivery(state);
        }
        return;
      }
      case "agent_end":
      case "error": {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        if (event.type === "error" && (!turn || !isActive(turn.status))) {
          // A non-terminal provider error is diagnostic only.
          this.emit(state, "turn.activity", { event }, meta2);
          return;
        }
        this.closeTurn(state, turn, {
          status: event.type === "error" ? "failed" : meta.interrupted ? "interrupted" : "completed",
          endedAt: new Date(envelope.ts).toISOString(),
          ...(event.type === "error"
            ? {
                error: {
                  code: event.error.code,
                  message: event.error.message,
                  retriable: event.error.retriable ?? false,
                  traceId: event.error.traceId ?? "",
                },
              }
            : {}),
          kind: mapping.kind,
          payload: { event },
          meta: meta2,
        });
        return;
      }
      case "message_start": {
        const item = this.itemFromEvent(event, envelope, turnId, "streaming", mapping.itemType!);
        state.activeItems.set(item.id, item);
        if (event.message.role === "user") {
          this.observeTranscriptMessageStart(state.id, event.message.id);
        }
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId: item.id, event }, meta2);
        if (event.message.role === "user" && event.message.steering) {
          this.reservePromotedDelivery(state, event.message.id, turnId);
        }
        return;
      }
      case "tool_start":
      case "compaction_start": {
        const item = this.itemFromEvent(event, envelope, turnId, "streaming", mapping.itemType!);
        state.activeItems.set(item.id, item);
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId: item.id, event }, meta2);
        return;
      }
      case "message_update":
      case "tool_update": {
        const itemId = event.type === "message_update" ? event.message.id : event.toolCallId;
        const item = state.activeItems.get(itemId);
        if (item) {
          item.content =
            event.type === "message_update"
              ? applyMessageUpdate(item.content as UiMessage | undefined, event)
              : { ...(item.content as object), partialResult: event.partialResult };
        }
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId, event }, meta2);
        return;
      }
      case "user_message_persisted": {
        if (
          event.message.role === "user" &&
          event.message.steering &&
          event.optimisticMessageId === event.message.id
        ) {
          void this.acknowledgePromotedDelivery(state, event.optimisticMessageId, turnId);
        }
        const optimistic = state.activeItems.get(event.optimisticMessageId);
        if (!optimistic || optimistic.turnId !== turnId ||
            (optimistic.content as UiMessage)?.role !== "user" || event.message.role !== "user") return;
        state.activeItems.delete(event.optimisticMessageId);
        this.emit(state, mapping.kind, { itemType: "message", itemId: event.message.id, event }, meta2);
        return;
      }
      case "message_end":
      case "tool_end":
      case "compaction_end": {
        const item = this.itemFromEvent(event, envelope, turnId, "completed", mapping.itemType!);
        state.activeItems.delete(item.id);
        this.emit(state, mapping.kind, { itemType: mapping.itemType, itemId: item.id, event }, meta2);
        if (event.type === "message_end" && event.message.role === "user" && event.message.steering) {
          this.finishPromotedDelivery(state, event.message.id, turnId);
        }
        if (
          !envelope.parentToolCallId &&
          !envelope.nestedParentToolCallId &&
          (event.type === "message_end" || event.type === "tool_end")
        ) {
          void this.retryPromotedDelivery(state);
        }
        // A manual compaction occupies the runtime without a turn; let the
        // queue run once it ends.
        if (event.type === "compaction_end") void this.drain(state.id);
        return;
      }
      case "tool_permission_request": {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        if (turn) turn.status = "waiting_approval";
        state.status = "waiting_permission";
        const approval = this.approvals.fromToolPermission(event.request, {
          turnId: turn?.id ?? turnId ?? "", revision: state.revision + 1,
          lifetimeMs: this.approvalLifetime(state), allowSession: this.allowRemoteSessionGrants,
        });
        this.emit(state, "approval.requested", approval, meta2);
        return;
      }
      case "asktool_request": {
        const turn = turnId ? state.turns.get(turnId) : undefined;
        if (turn) turn.status = "waiting_input";
        const request = this.inputFromAsktool(event.request, state, turn?.id ?? turnId ?? "", envelope);
        state.pendingInputs.set(request.id, { request, original: event.request });
        this.emit(state, "input.requested", request, meta2);
        return;
      }
      case "expert_confirmation_request": {
        // Session Experts are local-only in v1; never leak raw Expert confirmation
        // payloads onto RACP `input.requested` (which strictly uses `RacpInputRequestSchema`).
        return;
      }
      case "expert_confirmation_resolved":
      case "session_task_changed": {
        this.emit(state, "session.changed", { event }, meta2);
        return;
      }
      case "planning_state": {
        const planning: PlanningStateEvent = { ...event, sessionId: state.id };
        state.planningState = planning.state;
        const approval = this.approvals.fromPlanningState(planning, {
          turnId: turnId ?? state.activeTurnId ?? "",
          revision: state.revision + 1,
          lifetimeMs: this.approvalLifetime(state),
        });
        this.emit(state, "session.changed", { event: planning }, meta2);
        if (approval) this.emit(state, "approval.requested", approval, meta2);
        this.emitHostSessionChanged(state);
        if (planning.state !== "awaiting_approval") void this.drain(state.id);
        return;
      }
      case "status": {
        this.applyStatus(state, event.status);
        this.emit(state, "turn.activity", { event }, meta2);
        return;
      }
      case "usage":
      case "subagent_usage":
      case "turn_start":
      case "turn_end":
      case "request_idle":
        this.emit(state, "turn.activity", { event }, meta2);
        return;
      default: {
        const exhaustive: never = event;
        throw new Error(`unhandled agent event ${String((exhaustive as { type?: string }).type)}`);
      }
    }
  }

  /** The local desktop settled an approval through its own card. */
  settleApprovalExternally(
    approvalId: string,
    outcome: { decision?: RacpApprovalResult["decision"]; permissionMode?: RacpPermissionMode; status?: RacpApprovalResult["status"] },
  ): RacpApprovalResult | null {
    const request = this.approvals.get(approvalId);
    if (!request) return null;
    const state = this.state(request.sessionId);
    const result = this.approvals.settle(approvalId, {
      status: outcome.status ?? "resolved",
      decision: outcome.decision,
      permissionMode: outcome.permissionMode,
      revision: state.revision + 1,
    });
    this.afterApproval(state, request.turnId);
    this.emit(state, "approval.resolved", result, { turnId: request.turnId });
    return result;
  }

  /** Announce a session the local user created, renamed, or archived. */
  publishSessionChange(kind: "session.created" | "session.changed" | "session.archived", summary: SessionSummary): void {
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    if (summary.planningState) state.planningState = summary.planningState;
    if (kind !== "session.created") this.emit(state, "session.changed", { session: summary }, {});
    this.hub.publish({ scope: "host", sessionId: summary.id, revision: state.revision, kind, payload: { session: summary } });
  }

  // -------------------------------------------------------------------------
  // RACP operations
  // -------------------------------------------------------------------------

  async attach(principal: Principal, params: AttachParams): Promise<AttachResult> {
    this.requireRole(principal, "session/attach");
    const summary = await this.requireSession(params.sessionId);
    await this.start();
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    await this.syncPendingApprovals(state);
    const role = params.role ?? highestRole(principal.roles);
    // Viewer is the least-privileged attach: any authenticated principal may
    // request it, and it never resumes a restored queue.
    if (role !== "viewer" && !principal.roles.includes(role) && !principal.roles.includes("owner")) {
      throw racpError("FORBIDDEN", `principal does not hold the ${role} role`);
    }
    if (role === "controller" || role === "owner") {
      this.pendingQueueAttachments.add(state.id);
      if (!(await this.resumeQueueAfterAttach(state))) {
        throw racpError("AGENT_UNAVAILABLE", "promoted transcript append is still pending", { retriable: true });
      }
      this.pendingQueueAttachments.delete(state.id);
    }
    const decision = this.hub.stream(state.id).replay(params.after);
    const replayComplete = decision.status !== "resync";
    const result: AttachResult = {
      session: this.toRacpSession(summary, state),
      role,
      replayComplete,
      ...(decision.status === "resync" ? { resyncReason: decision.reason } : {}),
    };
    if (params.includeSnapshot !== false) result.snapshot = await this.snapshot(state.id, summary);
    return result;
  }

  async retryPendingQueueAttachment(sessionId: string): Promise<void> {
    if (!this.pendingQueueAttachments.has(sessionId)) return;
    const state = this.states.get(sessionId);
    if (!state) return;
    if (await this.resumeQueueAfterAttach(state)) this.pendingQueueAttachments.delete(sessionId);
  }

  private async resumeQueueAfterAttach(state: SessionState): Promise<boolean> {
    if (!(await this.reconcilePromotedDeliveries(state))) return false;
    if (this.hasUncertainPromotedDelivery(state.id)) this.queue.hold(state.id);
    else {
      this.queue.resume(state.id);
      void this.drain(state.id);
    }
    return true;
  }

  /** Reconcile remaining promoted rows before releasing a queue after removal
   * or acknowledgement; a pending append must keep the session held. */
  private async resumeQueueAfterResolution(state: SessionState): Promise<void> {
    if (!(await this.resumeQueueAfterAttach(state))) {
      this.pendingQueueAttachments.add(state.id);
      return;
    }
    this.pendingQueueAttachments.delete(state.id);
    if (!this.hasUncertainPromotedDelivery(state.id)) {
      void this.retryPromotedDelivery(state);
    }
  }

  reserveTranscriptMessageId(
    sessionId: string,
    messageId: string,
    turnId?: string,
    options?: { steeringDelivery?: boolean; reuseAdmission?: boolean },
  ): (() => void) | undefined {
    return this.claimTranscriptMessageId(sessionId, messageId, "runtime", turnId, options)?.release;
  }

  private claimTranscriptMessageId(
    sessionId: string,
    messageId: string,
    owner: "admission" | "runtime",
    turnId?: string,
    options?: { steeringDelivery?: boolean; reuseAdmission?: boolean },
  ): TranscriptMessageReservation | undefined {
    const state = this.states.get(sessionId);
    const key = JSON.stringify([sessionId, messageId]);
    if (
      state?.activeItems.has(messageId) ||
      this.queue.list(sessionId).some((record) =>
        record.userMessageId === messageId ||
        (!options?.steeringDelivery && record.steeringMessageId === messageId)
      )
    ) return undefined;
    const existing = this.transcriptMessageReservations.get(key);
    if (existing) {
      if (options?.reuseAdmission && existing.owner === "admission") {
        // The immediate admission holds this reservation through its own
        // runtime.prompt call; the prompt handler must not release it early.
        return { messageId, release: () => {}, retainForTurn: () => {} };
      }
      return undefined;
    }

    const reservation: TranscriptMessageReservationRecord = {
      owner,
      started: false,
      release: () => {},
    };
    if (turnId) reservation.turnId = state ? this.resolveTurnId(state, turnId) : turnId;
    reservation.release = () => {
      if (this.transcriptMessageReservations.get(key) === reservation) {
        this.transcriptMessageReservations.delete(key);
      }
    };
    this.transcriptMessageReservations.set(key, reservation);
    return {
      messageId,
      release: reservation.release,
      retainForTurn: (activeTurnId) => {
        if (reservation.started) {
          reservation.release();
          return;
        }
        reservation.owner = "runtime";
        reservation.turnId = state ? this.resolveTurnId(state, activeTurnId) : activeTurnId;
      },
    };
  }

  private observeTranscriptMessageStart(sessionId: string, messageId: string): void {
    const key = JSON.stringify([sessionId, messageId]);
    const reservation = this.transcriptMessageReservations.get(key);
    if (!reservation) return;
    if (reservation.owner === "admission") reservation.started = true;
    else reservation.release();
  }

  private releaseAdmissionReservation(sessionId: string, messageId: string): void {
    const reservation = this.transcriptMessageReservations.get(JSON.stringify([sessionId, messageId]));
    if (reservation?.owner === "admission") reservation.release();
  }

  private async reconcilePromotedDeliveries(state: SessionState): Promise<boolean> {
    const promoted = this.queue.list(state.id).filter((record) =>
      record.priority !== undefined &&
      record.steerAttempted !== false &&
      !record.startGoal &&
      !record.sessionMessageId,
    );
    if (!promoted.length) return true;

    const persistedIds = new Set<string>();
    let queueChanged = false;
    for (const record of promoted) {
      // New steering deliveries reconcile by their server-minted transcript
      // message id; pre-v41 rows remain uncertain below.
      const messageId = record.steeringMessageId ?? (
        record.steerAttempted === undefined &&
        record.userMessageId && USER_MESSAGE_ID_PATTERN.test(record.userMessageId)
          ? record.userMessageId
          : record.id
      );
      const turn = state.turns.get(record.id);
      if (
        await this.hasPendingTranscriptMessage?.(state.id, messageId) &&
        !turn?.deliveryPending &&
        !turn?.deliveredIntoTurnId
      ) {
        return false;
      }
      const persisted = await this.sessions.containsMessage(state.id, messageId);
      // Pre-v41 rows lack a server-minted identity. A client id that now exists
      // in the transcript cannot prove it belongs to this steering attempt, so
      // keep those rows for manual confirmation instead of auto-removing them.
      const legacy = record.steerAttempted === undefined;
      if (persisted && !legacy) persistedIds.add(record.id);
      if ((!persisted || legacy) && !turn?.priorityPrincipal && !record.deliveryUncertain) {
        record.deliveryUncertain = true;
        queueChanged = true;
      }
    }
    if (queueChanged) this.notifyQueue(state.id);

    for (const record of promoted) {
      if (!persistedIds.has(record.id)) continue;
      await this.withAdmission(state.id, async () => {
        if (!this.queue.find(record.id)) return;
        this.ensureTurn(state, record.id);
        this.markDeliveredIntoAnotherTurn(state, record.id, record.id);
        await this.removeDeliveredInput(state, record.id);
      });
    }
    return true;
  }

  private async requirePromotedDeliveriesReconciled(state: SessionState): Promise<void> {
    if (await this.reconcilePromotedDeliveries(state)) return;
    throw racpError("AGENT_UNAVAILABLE", "promoted transcript append is still pending", { retriable: true });
  }

  private hasUncertainPromotedDelivery(sessionId: string): boolean {
    return this.queue.list(sessionId).some((record) => record.deliveryUncertain);
  }

  subscribe(principal: Principal, params: SubscribeParams, sink: SubscriptionSink): SubscribeResult {
    this.requireRole(principal, "events/subscribe");
    if (params.scope === "session") {
      const state = this.state(requireSessionId(params.sessionId));
      state.remoteSubscribers += 1;
      const wrapped: SubscriptionSink = {
        deliver: (envelope) => sink.deliver(envelope),
        close: (error, cursor) => {
          state.remoteSubscribers = Math.max(0, state.remoteSubscribers - 1);
          sink.close(error, cursor);
        },
      };
      return this.hub.subscribe(params, wrapped);
    }
    return this.hub.subscribe(params, sink);
  }

  unsubscribe(subscriptionId: string, sessionId?: string): boolean {
    const removed = this.hub.unsubscribe(subscriptionId);
    // A forgotten session stays forgotten when its last subscriber leaves.
    const state = sessionId ? this.states.get(sessionId) : undefined;
    if (removed && state) state.remoteSubscribers = Math.max(0, state.remoteSubscribers - 1);
    return removed;
  }

  ack(subscriptionId: string, sequence: number): void {
    this.hub.ack(subscriptionId, sequence);
  }

  startTurn(principal: Principal, params: StartTurnParams): Promise<StartTurnResult> {
    return this.admitTurn(principal, params, false);
  }

  /** Append even when idle. Promotion and admission share the same session lock. */
  enqueueTurn(principal: Principal, params: StartTurnParams, action?: EnqueueTurnAction): Promise<StartTurnResult> {
    return this.admitTurn(principal, params, true, action);
  }

  private async admitTurn(principal: Principal, params: StartTurnParams, forceQueue: boolean, action?: EnqueueTurnAction): Promise<StartTurnResult> {
    const sendNow = action === "send-now" || (typeof action === "object" && action?.sendNow === true);
    const onQueued = typeof action === "function" ? action : typeof action === "object" ? action.onQueued : undefined;
    this.requireRole(principal, "turn/start");
    if (sendNow) this.requireRole(principal, "turn/prioritize");
    await this.start();
    if (sendNow) await this.requirePromotedDeliveriesReconciled(this.state(params.sessionId));
    const requestedMessageId = params.input.userMessageId;
    const reservation = requestedMessageId && USER_MESSAGE_ID_PATTERN.test(requestedMessageId)
      ? this.claimTranscriptMessageId(params.sessionId, requestedMessageId, "admission")
      : undefined;
    try {
      const result = await this.withAdmission(params.sessionId, () =>
        this.startTurnAdmitted(principal, params, forceQueue, { sendNow, onQueued }, reservation));
      if (!forceQueue) return result;
      if (sendNow) await this.retryPromotedDelivery(this.state(params.sessionId));
      await this.drain(params.sessionId);
      return {
        ...result,
        turn: this.getTurn(result.turn.id),
        cursor: this.hub.stream(params.sessionId).cursor(),
      };
    } finally {
      if (reservation) this.releaseAdmissionReservation(params.sessionId, reservation.messageId);
    }
  }

  private async startTurnAdmitted(
    principal: Principal,
    params: StartTurnParams,
    forceQueue = false,
    action: { sendNow?: boolean; onQueued?: () => Promise<void> } = {},
    messageIdReservation?: TranscriptMessageReservation,
  ): Promise<StartTurnResult> {
    if (this.revokedSubjects.has(principal.subject)) throw racpError("FORBIDDEN", "the principal was revoked");
    const summary = await this.requireSession(params.sessionId);
    if (
      params.expectedWorkspaceIdentity !== undefined &&
      summary.workspaceIdentity !== params.expectedWorkspaceIdentity
    ) {
      throw racpError("WORKSPACE_CHANGED", "the session workspace changed after this work scope was authorized");
    }
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    const inputHash = hashInput(params.input);
    const idempotencyKey = params.idempotencyKey ?? params.context.idempotencyKey;
    if (idempotencyKey) {
      const remembered = this.idempotency.get(`${principal.subject}|${idempotencyKey}`);
      if (remembered) {
        if (remembered.inputHash !== inputHash) {
          throw racpError("IDEMPOTENCY_CONFLICT", "the idempotency key was reused with different input");
        }
        const turn = state.turns.get(remembered.turnId);
        if (turn) return { accepted: true, turn: this.toRacpTurn(state, turn), cursor: this.hub.stream(state.id).cursor() };
      }
    }
    const expected = params.context.expectedRevision;
    if (typeof expected === "number" && expected !== state.revision) {
      throw racpError("CONFLICT", "expected session revision is stale", {
        details: { expectedRevision: expected, revision: state.revision },
      });
    }
    const { effectivePermissionMode, permissionCeiling } = turnPermissionPolicy(summary.permissionMode, this.policy, principal);
    const admission: RacpTurnAdmission = forceQueue ? "queue" : params.admission ?? "reject_if_busy";
    const modeOrigin = params[TRUSTED_MODE_ORIGIN];
    const backgroundContinuation = params[TRUSTED_BACKGROUND_CONTINUATION];
    const busy = backgroundContinuation
      ? this.isOccupied(state) || this.queue.isHeld(state.id) || this.queue.peek(state.id)?.priority !== undefined ||
        (this.queue.size(state.id) > 0 && !this.runtime.isWaitingForResults?.(state.id))
      : this.isBusy(state);
    if ((modeOrigin || backgroundContinuation) && (busy || forceQueue)) {
      throw racpError("AGENT_BUSY", "the session already has an active or queued turn");
    }
    let turn: TurnRecord;
    let promotionDegraded = false;
    if (busy || forceQueue) {
      if (admission === "reject_if_busy") {
        throw racpError("AGENT_BUSY", "the session already has an active turn");
      }
      const requestedMessageId = messageIdReservation?.messageId;
      const rawMessageId = params.input.userMessageId?.length ? params.input.userMessageId : undefined;
      const messageIdInUse = requestedMessageId !== undefined && (
        this.queue.list(state.id).some((entry) => entry.userMessageId === requestedMessageId) ||
        await this.sessions.containsMessage(state.id, requestedMessageId) ||
        await this.hasPendingTranscriptMessage?.(state.id, requestedMessageId)
      );
      const recordId = this.ids.next("turn");
      let queuedMessageId = requestedMessageId ??
        (rawMessageId && !USER_MESSAGE_ID_PATTERN.test(rawMessageId) ? rawMessageId : undefined);
      if (messageIdInUse) {
        // Voice queue metadata requires a nonempty user_message_id. Give it
        // the queue identity so a reused transcript id cannot trap the push.
        queuedMessageId = params.input.voiceOrigin ? recordId : undefined;
      }
      const record: QueuedTurnRecord = {
        id: recordId,
        sessionId: state.id,
        principalSubject: principal.subject,
        content: params.input.text,
        startGoal: params.input.startGoal === true,
        ...(params.input.sessionMessageId ? { sessionMessageId: params.input.sessionMessageId } : {}),
        ...(queuedMessageId ? { userMessageId: queuedMessageId } : {}),
        ...(params.input.voiceOrigin ? { voiceOrigin: params.input.voiceOrigin } : {}),
        ...(params.input.attachments ? { attachments: params.input.attachments } : {}),
        effectivePermissionMode,
        ...(permissionCeiling ? { permissionCeiling } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        inputHash,
        steerAttempted: false,
        createdAt: this.clock.now(),
      };
      const position = await this.queue.push(record);
      if (messageIdReservation) {
        this.releaseAdmissionReservation(state.id, messageIdReservation.messageId);
      }
      turn = this.ensureTurn(state, record.id);
      const targets = params[COMPOSER_REFERENCES];
      if (targets?.length) turn[COMPOSER_REFERENCES] = targets;
      turn.status = "queued";
      turn.admission = "queue";
      turn.queuePosition = position;
      turn.effectivePermissionMode = effectivePermissionMode;
      turn.permissionCeiling = permissionCeiling;
      turn.idempotencyKey = idempotencyKey;
      turn.principalSubject = principal.subject;
      if (action.sendNow === true) {
        const promotion = await this.queue.promoteTurn(state.id, turn, principal, "new-draft");
        if (promotion === "promoted") {
          this.renumberQueue(state);
          // admitTurn awaits the drain outside this lock; don't launch a competing pass.
          if (!this.hasUncertainPromotedDelivery(state.id)) this.queue.resume(state.id);
        } else {
          promotionDegraded = true;
        }
      }
      this.emit(state, "turn.queued", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
      this.notifyQueue(state.id);
      if (action.onQueued) await action.onQueued();
    } else {
      let userMessageId = messageIdReservation?.messageId;
      if (userMessageId && (
        await this.sessions.containsMessage(state.id, userMessageId) ||
        await this.hasPendingTranscriptMessage?.(state.id, userMessageId)
      )) {
        messageIdReservation?.release();
        userMessageId = undefined;
      }
      if (!messageIdReservation && params.input.userMessageId?.length &&
          !USER_MESSAGE_ID_PATTERN.test(params.input.userMessageId)) {
        userMessageId = params.input.userMessageId;
      }
      const started = await this.runtime.prompt({
        ...(params[COMPOSER_REFERENCES] ? { [COMPOSER_REFERENCES]: params[COMPOSER_REFERENCES] } : {}),
        ...(modeOrigin ? { [TRUSTED_MODE_ORIGIN]: modeOrigin } : {}),
        ...(backgroundContinuation ? { [TRUSTED_BACKGROUND_CONTINUATION]: backgroundContinuation } : {}),
        sessionId: state.id,
        content: params.input.text,
        ...(params.input.startGoal === undefined ? {} : { startGoal: params.input.startGoal }),
        ...(params.input.sessionMessageId ? { sessionMessageId: params.input.sessionMessageId } : {}),
        ...(userMessageId ? { userMessageId } : {}),
        ...(params.input.voiceOrigin ? { voiceOrigin: params.input.voiceOrigin } : {}),
        ...(params.input.attachments ? { attachments: params.input.attachments } : {}),
        effectivePermissionMode,
        ...(permissionCeiling ? { permissionCeiling } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        principal,
      });
      turn = this.ensureTurn(state, started.turnId);
      if (!isTerminal(turn.status) && !isActive(turn.status)) turn.status = "running";
      turn.admission = admission;
      turn.effectivePermissionMode = effectivePermissionMode;
      turn.permissionCeiling = permissionCeiling;
      turn.idempotencyKey = idempotencyKey;
      turn.principalSubject = principal.subject;
      state.activeTurnId = turn.id;
      state.status = "running";
      if (userMessageId) messageIdReservation?.retainForTurn(turn.id);
    }
    if (idempotencyKey) this.rememberIdempotency(`${principal.subject}|${idempotencyKey}`, {
      turnId: turn.id,
      inputHash,
      sessionId: state.id,
      ...(params.input.userMessageId ? { userMessageId: params.input.userMessageId } : {}),
      ...(params.input.voiceOrigin ? { voiceOrigin: params.input.voiceOrigin } : {}),
    });
    return {
      accepted: true,
      turn: this.toRacpTurn(state, turn),
      cursor: this.hub.stream(state.id).cursor(),
      ...(promotionDegraded ? { promotion: "degraded" as const } : {}),
    };
  }

  getTurn(turnId: string): RacpTurn {
    const state = this.stateForTurn(turnId);
    return this.toRacpTurn(state, state.turns.get(turnId)!);
  }

  /** Read-only, session-scoped reconciliation for an already issued request key. */
  lookupTurnByIdempotency(
    principal: Principal,
    request: {
      sessionId: string;
      idempotencyKey: string;
      userMessageId: string;
      voiceOrigin: { callId: string; operationId: string };
    },
  ): RacpTurn | undefined {
    this.requireRole(principal, "turn/get");
    const { sessionId, idempotencyKey, userMessageId, voiceOrigin } = request;
    if (!sessionId.trim() || !idempotencyKey.trim() || !userMessageId.trim()) return undefined;
    const remembered = this.idempotency.get(`${principal.subject}|${idempotencyKey}`);
    const rememberedMatches = remembered?.sessionId === sessionId &&
      remembered.userMessageId === userMessageId &&
      remembered.voiceOrigin?.callId === voiceOrigin.callId &&
      remembered.voiceOrigin.operationId === voiceOrigin.operationId;
    const queued = this.queue.list(sessionId).find((record) =>
      record.idempotencyKey === idempotencyKey &&
      (record.userMessageId === userMessageId || record.userMessageId === record.id) &&
      record.voiceOrigin?.callId === voiceOrigin.callId &&
      record.voiceOrigin.operationId === voiceOrigin.operationId,
    );
    const turnId = rememberedMatches ? remembered.turnId : queued?.id;
    if (!turnId) return undefined;
    const state = this.states.get(sessionId);
    const turn = state?.turns.get(turnId);
    if (state && turn?.sessionId === sessionId) return this.toRacpTurn(state, turn);
    if (queued?.id === turnId) {
      return {
        id: queued.id,
        sessionId: queued.sessionId,
        status: "queued",
        admission: "queue",
        effectivePermissionMode: queued.effectivePermissionMode,
        ...(queued.idempotencyKey ? { idempotencyKey: queued.idempotencyKey } : {}),
      };
    }
    return undefined;
  }

  /** Capture the current Host-owned turn identity synchronously at ingress. */
  observeWorkTarget(sessionId: string): { activeTurnId: string | null } {
    return { activeTurnId: findActiveTurn(this.states.get(sessionId))?.id ?? null };
  }

  /** Read live work state without loading transcript history or message text. */
  async workSnapshot(sessionId: string): Promise<AgentWorkSnapshot> {
    const summary = await this.requireSession(sessionId);
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    const active = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    const queue = this.queue.list(state.id).map((record, index) => ({ queueEntryId: record.id, position: index + 1 }));
    const pendingApprovals = this.approvals.list(sessionId).length > 0;
    const pendingInputs = state.pendingInputs.size > 0;
    const activeStatus = active?.status;
    const workState: AgentWorkSnapshot["state"] = pendingApprovals || activeStatus === "waiting_approval"
      ? "waiting-permission"
      : pendingInputs || activeStatus === "waiting_input"
        ? "waiting-input"
        : activeStatus !== undefined && isActive(activeStatus)
          ? "running"
          : "idle";
    return {
      sessionId: state.id,
      mode: summary.mode,
      state: workState,
      ...(active ? { activeTurnId: active.id, activeTurnStatus: active.status } : {}),
      queue,
      revision: state.revision,
    };
  }

  /**
   * Add a message to the running turn. It runs under that turn's grants, so it
   * joins only when the caller's own turn would be held to the same ones.
   */
  async steerTurn(principal: Principal, turnId: string, input: Pick<TurnSteerRequest, "content" | "attachments">): Promise<RacpTurn> {
    this.requireRole(principal, "turn/steer");
    if (!this.runtime.steer) throw racpError("CAPABILITY_UNAVAILABLE", "this Host cannot add to a running turn");
    const state = this.stateForTurn(turnId);
    const session = await this.requireSession(state.id);
    if (this.revokedSubjects.has(principal.subject)) throw racpError("FORBIDDEN", "the principal was revoked");
    const turn = state.turns.get(turnId)!;
    const runtimeTurnId = turn.runtimeTurnId ?? turn.id;
    if (this.activeRuntimeTurnId(state.id) !== runtimeTurnId) throw racpError("CONFLICT", "the turn is not running");
    const own = turnPermissionPolicy(session.permissionMode, this.policy, principal);
    if ((turn.effectivePermissionMode ?? session.permissionMode) !== own.effectivePermissionMode || turn.permissionCeiling !== own.permissionCeiling) {
      throw racpError("FORBIDDEN", "the running turn has other permissions; queue the message instead");
    }
    const { accepted } = await this.runtime.steer({ sessionId: state.id, turnId: runtimeTurnId, ...input, principal });
    if (!accepted) throw racpError("CONFLICT", "the turn did not take the message; queue it instead");
    return this.toRacpTurn(state, turn);
  }

  async stopTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/stop");
    const state = this.stateForTurn(turnId);
    const turn = state.turns.get(turnId)!;
    if (turn.status === "queued") return this.cancelTurn(principal, turnId);
    if (isActive(turn.status)) await this.runtime.stop(state.id);
    return this.toRacpTurn(state, turn);
  }

  async interruptTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/interrupt");
    const state = this.stateForTurn(turnId);
    const turn = state.turns.get(turnId)!;
    if (turn.status === "queued") return this.cancelTurn(principal, turnId);
    if (isActive(turn.status)) await this.runtime.abort(state.id, turn.runtimeTurnId ?? turn.id);
    return this.toRacpTurn(state, turn);
  }

  async cancelTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/cancel");
    const state = this.stateForTurn(turnId);
    const hadUncertainDelivery = this.hasUncertainPromotedDelivery(state.id);
    const record = this.queue.find(turnId);
    if (!record?.deliveryUncertain) await this.requirePromotedDeliveriesReconciled(state);
    const canceled = await this.withAdmission(state.id, async () => {
      const turn = state.turns.get(turnId)!;
      if (turn.deliveryPending || turn.deliveredIntoTurnId || turn.status !== "queued") {
        if (turn.status === "canceled" && !turn.deliveryPending && !turn.deliveredIntoTurnId) return this.toRacpTurn(state, turn);
        throw racpError("CONFLICT", "the queued message has already started; use Stop to stop the running turn");
      }
      return this.cancelQueued(state, turn);
    });
    if (hadUncertainDelivery) await this.resumeQueueAfterResolution(state);
    return canceled;
  }

  /**
   * Refuse new turns from a revoked principal and cancel its queued ones,
   * including a turn whose admission was already in flight.
   */
  async revokePrincipal(subject: string): Promise<void> {
    this.revokedSubjects.add(subject);
    const sessionIds = new Set([...this.queue.sessionIds(), ...this.admissions.keys()]);
    await Promise.all([...sessionIds].map((sessionId) => this.withAdmission(sessionId, async () => {
      const state = this.state(sessionId);
      for (const record of this.queue.list(sessionId).filter((entry) => entry.principalSubject === subject)) {
        const turn = this.ensureTurn(state, record.id);
        if (turn.status === "queued" && !turn.deliveryPending && !turn.deliveredIntoTurnId) await this.cancelQueued(state, turn);
      }
    })));
  }

  /** The session an open approval or input request belongs to. */
  sessionOfRequest(id: string): string | undefined {
    return this.approvals.get(id)?.sessionId ??
      [...this.states.keys()].find((sessionId) => this.pendingInputRequests(sessionId).some((entry) => entry.input.id === id));
  }

  /** Remove a collaboration delivery from both the live and durable queue. */
  async cancelSessionMessage(principal: Principal, sessionId: string, messageId: string): Promise<boolean> {
    this.requireRole(principal, "turn/cancel");
    return this.withAdmission(sessionId, async () => {
      const record = this.queue.list(sessionId).find((entry) => entry.sessionMessageId === messageId);
      if (!record) return false;
      const state = this.state(sessionId);
      await this.cancelQueued(state, this.ensureTurn(state, record.id));
      return true;
    });
  }

  /** Reconcile Host-updated receipt previews without releasing a restored queue. */
  async refreshDeliveries(sessionId: string): Promise<void> {
    await this.withAdmission(sessionId, async () => {
      const { changed, removed } = await this.queue.refreshDeliveries(sessionId);
      const state = this.state(sessionId);
      for (const entry of removed) await this.cancelQueued(state, this.ensureTurn(state, entry.id));
      if (changed && !removed.length) this.notifyQueue(sessionId);
    });
  }

  /** Promote queued input and deliver it into the active turn when possible. */
  async prioritizeTurn(principal: Principal, turnId: string): Promise<RacpTurn> {
    this.requireRole(principal, "turn/prioritize");
    const state = this.stateForTurn(turnId);
    await this.requirePromotedDeliveriesReconciled(state);
    await this.withAdmission(state.id, async () => {
      await this.queue.promoteTurn(state.id, state.turns.get(turnId), principal, "existing");
      this.afterQueueMove(state, turnId);
    });
    // Keep runtime delivery outside the admission lock.
    await this.retryPromotedDelivery(state);
    return this.toRacpTurn(state, this.ensureTurn(state, turnId));
  }

  /** A Send now may race the first runtime event or be refused at a turn boundary. */
  private retryPromotedDelivery(state: SessionState): Promise<void> | undefined {
    const runtimeTurnId = this.activeRuntimeTurnId(state.id);
    const head = this.queue.peek(state.id);
    if (head?.deliveryUncertain) return;
    const principal = head && state.turns.get(head.id)?.priorityPrincipal;
    if (!runtimeTurnId || head?.priority === undefined || !principal) return;
    return this.deliverPromotedBlock(state, runtimeTurnId, principal);
  }

  private reservePromotedDelivery(state: SessionState, deliveryId: string, turnId?: string): void {
    const record = this.findPromotedDelivery(state.id, deliveryId);
    if (!record) return;
    const turn = this.ensureTurn(state, record.id);
    if (turn.deliveredIntoTurnId || turn.deliveryTurnId !== turnId) return;
    turn.deliveryPending = true;
    turn.deliveryObserved = true;
    turn.deliveryTurnId = turnId;
  }

  private finishPromotedDelivery(state: SessionState, deliveryId: string, turnId?: string): void {
    const record = this.findPromotedDelivery(state.id, deliveryId);
    if (!record) return;
    const turn = this.ensureTurn(state, record.id);
    if (!turn.deliveryObserved || turn.deliveredIntoTurnId) return;
    turn.deliveryFinished = true;
    turn.deliveryTurnId = turnId;
  }

  async failPromotedDeliveryPersistence(sessionId: string, deliveryId: string): Promise<void> {
    const state = this.states.get(sessionId);
    if (!state) return;
    const uncertain = await this.withAdmission(sessionId, async () => {
      // A concurrent reconciliation or removal may have settled this row while
      // the callback waited for admission; never hold a detached queue entry.
      const record = this.findPromotedDelivery(sessionId, deliveryId);
      if (!record) return false;
      const turn = this.ensureTurn(state, record.id);
      if (!turn.deliveryObserved || turn.deliveredIntoTurnId) return false;
      record.deliveryUncertain = true;
      turn.deliveryPending = false;
      turn.deliveryObserved = false;
      turn.deliveryFinished = false;
      turn.deliveryTurnId = undefined;
      this.queue.hold(sessionId);
      return true;
    });
    if (uncertain) this.notifyQueue(sessionId);
  }

  private async acknowledgePromotedDelivery(
    state: SessionState,
    deliveryId: string,
    turnId?: string,
  ): Promise<void> {
    const record = this.findPromotedDelivery(state.id, deliveryId);
    if (!record) return;
    const removed = await this.withAdmission(state.id, async () => {
      const turn = this.ensureTurn(state, record.id);
      if (turn.deliveredIntoTurnId) {
        return this.removeDeliveredInput(state, record.id);
      }
      if (record.deliveryUncertain) {
        this.markDeliveredIntoAnotherTurn(state, record.id, turn.deliveryTurnId ?? turnId ?? "");
        return this.removeDeliveredInput(state, record.id);
      }
      if (!turn.deliveryPending && !turn.deliveryObserved) return undefined;
      if (!turn.deliveryFinished) return undefined;
      this.markDeliveredIntoAnotherTurn(
        state,
        record.id,
        turn.deliveryTurnId ?? turnId ?? "",
      );
      return this.removeDeliveredInput(state, record.id);
    });
    if (removed !== undefined) await this.resumeQueueAfterResolution(state);
  }

  private findPromotedDelivery(sessionId: string, messageId: string): QueuedTurnRecord | undefined {
    return this.queue.list(sessionId).find((record) => {
      if (record.priority === undefined) return false;
      if (record.steeringMessageId !== undefined) return record.steeringMessageId === messageId;
      // Marked rows without a minted steering id reconcile by queue id.
      // Pre-v41 rows stay uncertain and require explicit removal.
      return record.steerAttempted === true && record.id === messageId;
    });
  }

  /** The active turn by this module's own id, as `turn/stop` expects it. */
  activeTurnId(sessionId: string): string | undefined {
    return findActiveTurn(this.states.get(sessionId))?.id;
  }

  /** The runtime id of a live turn, optionally limited to its admitting principal. */
  activeRuntimeTurnId(sessionId: string, subject?: string): string | undefined {
    const turn = findActiveTurn(this.states.get(sessionId));
    return turn && (subject === undefined || turn.principalSubject === subject) ? turn.runtimeTurnId ?? turn.id : undefined;
  }

  /**
   * Swap a queued turn with its adjacent plain-queue neighbour. A promoted
   * entry, an entry already at that edge, or a missing entry is a no-op
   * (`moved: false`). Reordering uses the same controller permission as
   * prioritizing: RACP has no separate reorder operation.
   */
  async reorderTurn(
    principal: Principal,
    turnId: string,
    direction: QueueReorderDirection,
  ): Promise<{ moved: boolean }> {
    this.requireRole(principal, "turn/prioritize");
    const state = this.stateForTurn(turnId);
    await this.requirePromotedDeliveriesReconciled(state);
    return this.withAdmission(state.id, async () => {
      const turn = state.turns.get(turnId)!;
      if (turn.deliveryPending || turn.deliveredIntoTurnId || turn.status !== "queued") {
        throw racpError("CONFLICT", "only a queued turn can be reordered");
      }
      if (!(await this.queue.reorder(state.id, turn.id, direction))) return { moved: false };
      this.afterQueueMove(state, turn.id);
      return { moved: true };
    });
  }

  /** Publish one queue move and let an idle session drain the new head. */
  private afterQueueMove(state: SessionState, turnId: string): void {
    this.renumberQueue(state);
    const turn = state.turns.get(turnId);
    if (turn) this.emit(state, "turn.queued", { turn: this.toRacpTurn(state, turn) }, { turnId });
    this.notifyQueue(state.id);
    if (!this.hasUncertainPromotedDelivery(state.id)) {
      this.queue.resume(state.id);
      void this.drain(state.id);
    }
  }

  async respondApproval(principal: Principal, response: RacpApprovalResponse): Promise<RacpApprovalResult> {
    this.requireRole(principal, "approval/respond");
    const request = this.approvals.get(response.approvalId);
    const remembered = this.approvals.result(response.approvalId);
    if (!request && !remembered) throw racpError("NOT_FOUND", `approval ${response.approvalId} is not open`);
    const state = this.state((request ?? { sessionId: this.sessionOfResult(response.approvalId) }).sessionId);
    if (response.decision === "allow-session" && !this.allowRemoteSessionGrants && !principal.pairedDevice) {
      throw racpError("FORBIDDEN", "remote session grants are not allowed by Host policy");
    }
    const result = await this.approvals.resolve(response, principal, state.revision + 1);
    if (!result.alreadyResolved) {
      this.afterApproval(state, request?.turnId);
      this.emit(state, "approval.resolved", result, { turnId: request?.turnId });
    }
    return result;
  }

  async respondInput(principal: Principal, response: RacpInputResponse): Promise<{ inputId: string; status: "resolved" }> {
    this.requireRole(principal, "input/respond");
    let found: { state: SessionState; entry: { request: RacpInputRequest; original: AskToolRequest } } | undefined;
    for (const state of this.states.values()) {
      const entry = state.pendingInputs.get(response.inputId);
      if (entry) found = { state, entry };
    }
    if (!found) throw racpError("NOT_FOUND", `input request ${response.inputId} is not open`);
    const { state, entry } = found;
    if (response.answers.length !== entry.request.questions.length) {
      throw racpError("INVALID_ARGUMENT", "answers must match the number of questions");
    }
    await this.runtime.respondInput({
      requestId: entry.original.requestId,
      sessionId: entry.original.sessionId,
      answers: response.answers,
    });
    state.pendingInputs.delete(response.inputId);
    const turn = state.turns.get(entry.request.turnId);
    if (turn && turn.status === "waiting_input") turn.status = "running";
    this.emit(state, "input.resolved", { inputId: response.inputId, status: "resolved", by: principal.subject }, { turnId: entry.request.turnId });
    return { inputId: response.inputId, status: "resolved" };
  }

  async history(
    principal: Principal,
    params: { sessionId: string; beforeItemId?: string; limit?: number },
  ): Promise<{ items: RacpItemSummary[]; hasMore: boolean; revision: number }> {
    this.requireRole(principal, "session/history");
    const state = this.state(params.sessionId);
    const limit = Math.max(1, Math.min(params.limit ?? 100, 200));
    const page = await this.sessions.history(params.sessionId, {
      limit,
      ...(params.beforeItemId ? { beforeItemId: params.beforeItemId } : {}),
    });
    return { ...page, revision: state.revision };
  }

  async snapshot(sessionId: string, summary?: SessionSummary): Promise<RacpSessionSnapshot> {
    const resolved = summary ?? (await this.requireSession(sessionId));
    const state = this.state(sessionId);
    const page = await this.sessions.history(sessionId, { limit: this.snapshotItems });
    const activeTurn = state.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
    return {
      session: this.toRacpSession(resolved, state),
      ...(activeTurn ? { activeTurn: this.toRacpTurn(state, activeTurn) } : {}),
      queuedTurns: this.queue.list(sessionId).map((record) => this.toRacpTurn(state, this.ensureTurn(state, record.id))),
      items: page.items,
      activeItems: [...state.activeItems.values()],
      pendingApprovals: this.approvals.list(sessionId),
      pendingInputs: [...state.pendingInputs.values()].map((entry) => entry.request),
      hasMoreHistory: page.hasMore,
      cursor: this.hub.stream(sessionId).cursor(),
      revision: state.revision,
      generatedAt: new Date(this.clock.now()).toISOString(),
    };
  }

  pendingApprovals(sessionId?: string): RacpApprovalRequest[] {
    return this.approvals.list(sessionId);
  }

  /**
   * Open interactive inputs of one session, oldest first: the same entries a
   * late-attaching client reads as `snapshot().pendingInputs`, without a
   * history read. The paired original request carries the runtime request id
   * and tool call the answer has to be resolved against.
   */
  pendingInputRequests(sessionId: string): Array<{ input: RacpInputRequest; original: AskToolRequest }> {
    return [...this.state(sessionId).pendingInputs.values()].map((entry) => ({
      input: entry.request,
      original: entry.original,
    }));
  }

  /** The RACP view of a session the caller already fetched: its durable summary plus live state. */
  describeSession(summary: SessionSummary): RacpSession {
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    return this.toRacpSession(summary, state);
  }

  queuedTurns(sessionId: string): RacpTurn[] {
    return this.queueEntries(sessionId).map((entry) => entry.turn);
  }

  /** Queued turns with their prompts, in delivery order. */
  queueEntries(sessionId: string): QueueEntryView[] {
    const state = this.state(sessionId);
    return this.queue.list(sessionId).map((record) => ({
      turn: this.toRacpTurn(state, this.ensureTurn(state, record.id)),
      content: record.content,
      ...(record.sessionMessageId ? { sessionMessageId: record.sessionMessageId } : {}),
      ...(record.userMessageId ? { userMessageId: record.userMessageId } : {}),
      ...(record.deliveryUncertain ? { deliveryUncertain: true } : {}),
      ...(record.voiceOrigin ? { voiceOrigin: record.voiceOrigin } : {}),
      ...(record.attachments ? { attachments: record.attachments } : {}),
      ...(record.priority !== undefined ? { priority: record.priority } : {}),
    }));
  }

  /**
   * Close one turn because its owner (Electron Main / the runtime) settled it.
   *
   * `ingest` only sees terminal *events*, and a real abort does not always
   * produce one that is allowed to land: Main drops a terminal event for a turn
   * it no longer owns (`isStaleTerminalEvent`), and the runtime need not emit one
   * at all. The Host would then keep the turn active and never release the queue
   * it holds, so the settlement itself closes the turn here. Idempotent: a turn
   * that is already terminal only retries the drain.
   */
  endTurn(
    sessionId: string,
    turnId: string,
    status: TurnRecord["status"],
    options: { error?: NonNullable<TurnRecord["error"]> } = {},
  ): void {
    const state = this.state(sessionId);
    const turn = state.turns.get(this.resolveTurnId(state, turnId));
    if (turn && isActive(turn.status)) {
      this.closeTurn(state, turn, {
        status,
        endedAt: new Date(this.clock.now()).toISOString(),
        ...(options.error ? { error: options.error } : {}),
        kind: turnEventKindForStatus(status),
        payload: {},
        meta: { turnId: turn.id },
      });
      return;
    }
    void this.drain(state.id);
  }

  /** Let the queue of an idle session run, e.g. after the runtime became free. */
  kick(sessionId: string): void {
    void this.drain(sessionId);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * Apply one terminal turn state, release everything that turn held, publish
   * it, and let the queue run. Both entry points — a terminal runtime event and
   * a settlement reported by the turn's owner — funnel through here.
   */
  private closeTurn(
    state: SessionState,
    turn: TurnRecord | undefined,
    outcome: {
      status: TurnRecord["status"];
      endedAt: string;
      error?: NonNullable<TurnRecord["error"]>;
      kind: Parameters<EventHub["publish"]>[0]["kind"];
      payload: Record<string, unknown>;
      meta: { turnId?: string; parentToolCallId?: string; nestedParentToolCallId?: string; agentName?: string };
    },
  ): void {
    let queueChanged = false;
    if (turn) {
      for (const record of this.queue.list(state.id)) {
        const delivery = state.turns.get(record.id);
        if (
          record.priority !== undefined &&
          delivery?.deliveryObserved &&
          !delivery.deliveryFinished &&
          delivery.deliveryTurnId === turn.id
        ) {
          record.deliveryUncertain = true;
          delivery.deliveryPending = false;
          delivery.deliveryObserved = false;
          delivery.deliveryTurnId = undefined;
          this.queue.hold(state.id);
          queueChanged = true;
        }
      }
    }
    const endedTurnId = turn?.id ?? outcome.meta.turnId;
    if (endedTurnId) {
      for (const reservation of this.transcriptMessageReservations.values()) {
        if (
          reservation.owner === "runtime" &&
          (reservation.turnId === endedTurnId || reservation.turnId === turn?.runtimeTurnId)
        ) reservation.release();
      }
    }
    if (turn) {
      turn.status = outcome.status;
      turn.endedAt = outcome.endedAt;
      if (outcome.error) turn.error = outcome.error;
    }
    if (turn === undefined || state.activeTurnId === turn.id) {
      state.activeTurnId = undefined;
    }
    state.activeItems.clear();
    state.status = "idle";
    for (const closed of this.approvals.cancelForSession(state.id, state.revision + 1)) {
      this.emit(state, "approval.resolved", closed, outcome.meta);
    }
    for (const [inputId] of state.pendingInputs) {
      state.pendingInputs.delete(inputId);
      this.emit(state, "input.resolved", { inputId, status: "canceled" }, outcome.meta);
    }
    this.emit(state, outcome.kind, outcome.payload, outcome.meta);
    this.emitSessionChanged(state);
    if (queueChanged) this.notifyQueue(state.id);
    void this.drain(state.id);
  }

  private notifyQueue(sessionId: string): void {
    if (!this.onQueueChange) return;
    try {
      this.onQueueChange(sessionId, this.queueEntries(sessionId));
    } catch {
      // A listener failure must not affect the queue.
    }
  }

  private async drainAdmitted(sessionId: string): Promise<void> {
      while (true) {
        const state = this.state(sessionId);
        if (this.queue.isHeld(sessionId) || this.isOccupied(state)) return;
        const head = this.queue.peek(sessionId);
        if (head && head.priority === undefined && this.runtime.isWaitingForResults?.(sessionId)) return;
        const headTurn = head ? this.ensureTurn(state, head.id) : undefined;
        if (headTurn?.deliveryPending) return;
        if (headTurn?.deliveredIntoTurnId) {
          if (!(await this.removeDeliveredInput(state, headTurn.id))) return;
          continue;
        }
        const record = await this.queue.shift(sessionId);
        if (!record) return;
        const turn = this.ensureTurn(state, record.id);
        turn.principalSubject = record.principalSubject;
        this.startingQueuedTurns.set(sessionId, turn);
        try {
          const started = await this.runtime.prompt({
            sessionId,
            content: record.content,
            ...(turn[COMPOSER_REFERENCES] ? { [COMPOSER_REFERENCES]: turn[COMPOSER_REFERENCES] } : {}),
            ...(record.priority !== undefined && turn.priorityPrincipal?.pairedDevice === true && !record.startGoal && !record.sessionMessageId ? { immediateSend: true } : {}),
            startGoal: record.startGoal === true,
            ...(record.sessionMessageId ? { sessionMessageId: record.sessionMessageId } : {}),
            ...(record.userMessageId ? { userMessageId: record.userMessageId } : {}),
            ...(record.voiceOrigin ? { voiceOrigin: record.voiceOrigin } : {}),
            ...(record.attachments ? { attachments: record.attachments } : {}),
            effectivePermissionMode: record.effectivePermissionMode,
            ...(record.permissionCeiling ? { permissionCeiling: record.permissionCeiling } : {}),
            ...(record.idempotencyKey ? { idempotencyKey: record.idempotencyKey } : {}),
            principal: { subject: record.principalSubject, roles: ["controller"] },
          });
          turn.runtimeTurnId = started.turnId;
          turn.permissionCeiling = record.permissionCeiling;
          this.runtimeAliases.set(started.turnId, turn.id);
          if (!isActive(turn.status)) turn.status = "running";
          turn.queuePosition = undefined;
          turn.startedAt = turn.startedAt ?? new Date(this.clock.now()).toISOString();
          state.activeTurnId = turn.id;
          state.status = "running";
          this.renumberQueue(state);
          this.notifyQueue(sessionId);
          // The rest of the promoted block joins this turn as user input, so the
          // messages stay adjacent instead of waiting for their own turns
          // (ADR 0265). A runtime without steering keeps the previous behavior.
          if (turn.priorityPrincipal) {
            void this.deliverPromotedBlock(state, started.turnId, turn.priorityPrincipal);
          }
          return;
        } catch (error) {
          turn.status = "failed";
          turn.endedAt = new Date(this.clock.now()).toISOString();
          turn.error = {
            code: (error as { code?: string }).code ?? "INTERNAL",
            message: error instanceof Error ? error.message : String(error),
            retriable: false,
            traceId: "",
          };
          this.emit(state, "turn.failed", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
          this.renumberQueue(state);
          this.notifyQueue(sessionId);
        } finally {
          this.startingQueuedTurns.delete(sessionId);
        }
      }
  }

  private async drain(sessionId: string): Promise<void> {
    if (this.draining.has(sessionId)) {
      // The pass already running may have decided to stop before this request
      // arrived — the session was still busy, or the queue had not been written
      // yet. Dropping the request here is what strands a queue, so remember it
      // and let the running pass take another look before it finishes.
      this.drainPending.add(sessionId);
      return;
    }
    this.draining.add(sessionId);
    try {
      do {
        this.drainPending.delete(sessionId);
        await this.withAdmission(sessionId, () => this.drainAdmitted(sessionId));
      } while (this.drainPending.has(sessionId));
    } finally {
      this.draining.delete(sessionId);
    }
  }

  /**
   * Deliver promoted input into the active runtime turn (ADR 0265).
   * Runtime refusals are retried within a bounded budget; undelivered input
   * remains queued for its own turn at the next boundary.
   */
  private async deliverPromotedBlock(
    state: SessionState,
    runtimeTurnId: string,
    principal: Pick<Principal, "subject" | "pairedDevice">,
  ): Promise<void> {
    const steer = this.runtime.steer?.bind(this.runtime);
    if (!steer) return;
    for (let attempt = 0; attempt < PROMOTED_DELIVERY_ATTEMPTS; attempt += 1) {
      const delivery = await this.withAdmission(state.id, async () => {
        const record = this.queue.peek(state.id);
        // Receipt ledger inputs are immutable until their atomic Host claim;
        // never steer a preview into a turn that may still own a previous value.
        if (!record || record.priority === undefined || record.startGoal || record.sessionMessageId) return undefined;
        // Only rows promoted with a server-minted transcript identity can steer;
        // pre-v41 rows restore uncertain and need explicit removal.
        if (!record.steeringMessageId) return undefined;
        if (this.activeRuntimeTurnId(state.id) !== runtimeTurnId) return undefined;
        const active = state.turns.get(state.activeTurnId!);
        const externalDesktopTurn = active?.principalSubject === undefined && active?.runtimeTurnId === undefined;
        // Immediate delivery accepts only the paired caller's own input.
        if (!principal.pairedDevice || record.principalSubject !== principal.subject) return undefined;
        if (!externalDesktopTurn && active?.principalSubject !== principal.subject) return undefined;
        // Steering preserves grants: Desktop turns use the session mode;
        // module-admitted turns use their principal-specific ceiling.
        const activePermissionMode = externalDesktopTurn
          ? state.permissionMode
          : active?.effectivePermissionMode;
        if (activePermissionMode !== record.effectivePermissionMode) return undefined;
        // Input joins only a turn held to the same Host ceiling.
        if (active?.permissionCeiling !== record.permissionCeiling) return undefined;
        const turn = this.ensureTurn(state, record.id);
        if (turn.deliveryPending || turn.deliveredIntoTurnId) return undefined;
        if (record.steerAttempted !== true) {
          try {
            await this.queue.markSteering(state.id, record.id, true);
          } catch {
            // Without a durable attempt marker a restart could not tell this
            // steering delivery from a boundary row; leave it queued instead.
            return undefined;
          }
        }
        turn.deliveryPending = true;
        turn.deliveryObserved = false;
        turn.deliveryFinished = false;
        turn.deliveryTurnId = this.resolveTurnId(state, runtimeTurnId);
        return { head: record, targets: turn[COMPOSER_REFERENCES] };
      });
      if (!delivery) return;
      const { head, targets } = delivery;
      let accepted = false;
      let refused = false;
      let transportFailed = false;
      try {
        const result = await steer({
          sessionId: state.id,
          turnId: runtimeTurnId,
          deliveryId: head.steeringMessageId!,
          content: head.content,
          ...(targets ? { [COMPOSER_REFERENCES]: targets } : {}),
          ...(head.userMessageId ? { userMessageId: head.userMessageId } : {}),
          ...(head.voiceOrigin ? { voiceOrigin: head.voiceOrigin } : {}),
          ...(head.attachments ? { attachments: head.attachments } : {}),
          principal: { subject: head.principalSubject, roles: ["controller"] },
        });
        accepted = result.accepted;
        refused = !accepted;
      } catch (error) {
        const candidate = error as {
          code?: unknown;
          errorCode?: unknown;
          data?: { errorCode?: unknown };
        } | null;
        const code = candidate?.data?.errorCode ?? candidate?.errorCode ?? candidate?.code;
        if (code === "TURN_NOT_FOUND" || code === "AGENT_BUSY") {
          // The runtime refused before accepting steering; keep the row for
          // the next turn boundary instead of treating it as uncertain.
          accepted = false;
          refused = true;
        } else {
          // A lost response may still have reached the runtime. Keep the attempt
          // marker and treat the outcome as uncertain instead of retrying or
          // letting a boundary delivery send the same input again.
          accepted = false;
          transportFailed = true;
        }
      }
      let deliveryBecameUncertain = false;
      const continueDelivery = await this.withAdmission(state.id, async () => {
        const turn = this.ensureTurn(state, head.id);
        if (turn.deliveredIntoTurnId) return true;
        if (this.activeRuntimeTurnId(state.id) !== runtimeTurnId) {
          turn.deliveryPending = false;
          if (accepted || turn.deliveryObserved || transportFailed) {
            head.deliveryUncertain = true;
            this.queue.hold(state.id);
            deliveryBecameUncertain = true;
            return false;
          }
          if (refused) await this.clearSteeringAttempt(state, head.id);
          turn.deliveryTurnId = undefined;
          return true;
        }
        if (!accepted && !turn.deliveryObserved) {
          turn.deliveryPending = false;
          if (transportFailed) {
            head.deliveryUncertain = true;
            this.queue.hold(state.id);
            deliveryBecameUncertain = true;
            return false;
          }
          if (refused) await this.clearSteeringAttempt(state, head.id);
          return true;
        }
        turn.deliveryPending = true;
        turn.deliveryObserved = true;
        turn.deliveryTurnId = state.activeTurnId ?? runtimeTurnId;
        return accepted;
      });
      if (deliveryBecameUncertain) this.notifyQueue(state.id);
      void this.drain(state.id);
      if (!continueDelivery || transportFailed) return;
      if (!accepted) await delay(PROMOTED_DELIVERY_RETRY_MS);
    }
  }

  /** A refused steering attempt leaves the row an ordinary boundary delivery. */
  private async clearSteeringAttempt(state: SessionState, id: string): Promise<void> {
    try {
      await this.queue.markSteering(state.id, id, false);
    } catch {
      // The persisted attempt stays set, so restart recovery remains cautious.
    }
  }

  /** Keep accepted inputs out of execution even when durable cleanup fails. */
  private async removeDeliveredInput(state: SessionState, turnId: string): Promise<boolean> {
    try {
      await this.queue.remove(state.id, turnId);
      this.renumberQueue(state);
      this.notifyQueue(state.id);
      return true;
    } catch {
      this.emit(state, "turn.activity", {
        event: {
          type: "error",
          error: {
            code: "INTERNAL",
            message: "Delivered input could not be removed from the durable queue",
            retriable: true,
            traceId: "",
          },
        },
      }, { turnId });
      return false;
    }
  }

  /**
   * An injected entry never runs its own turn: its input was delivered into the
   * turn that was already running, and the transcript rows come from that turn's
   * steering messages. Its RACP turn is canceled so no client is left believing a
   * queued turn is still waiting.
   */
  private markDeliveredIntoAnotherTurn(state: SessionState, turnId: string, runtimeTurnId: string): void {
    const turn = state.turns.get(turnId);
    // A delivered entry is queued, not active: it never occupied the session, so
    // the check is "not already terminal" rather than `isActive`.
    if (!turn || isTerminal(turn.status)) return;
    turn.deliveredIntoTurnId = runtimeTurnId;
    turn.status = "canceled";
    turn.deliveryPending = false;
    turn.deliveryObserved = false;
    turn.deliveryFinished = false;
    turn.deliveryTurnId = undefined;
    turn.queuePosition = undefined;
    turn.endedAt = new Date(this.clock.now()).toISOString();
    this.emit(state, "turn.canceled", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
  }

  /** Keep busy checks and queue writes atomic across concurrent senders. */
  private async withAdmission<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.admissions.get(sessionId) ?? Promise.resolve();
    const result = previous.then(operation);
    const settled = result.then(() => undefined, () => undefined);
    this.admissions.set(sessionId, settled);
    try {
      return await result;
    } finally {
      if (this.admissions.get(sessionId) === settled) this.admissions.delete(sessionId);
    }
  }

  private async cancelQueued(state: SessionState, turn: TurnRecord): Promise<RacpTurn> {
    if (turn.deliveryPending || turn.deliveredIntoTurnId) {
      throw racpError("CONFLICT", "the queued message has already started; use Stop to stop the running turn");
    }
    const removed = await this.queue.remove(state.id, turn.id);
    if (removed || turn.status === "queued") {
      turn.status = "canceled";
      turn.queuePosition = undefined;
      turn.endedAt = new Date(this.clock.now()).toISOString();
      this.emit(state, "turn.canceled", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
      this.renumberQueue(state);
      this.notifyQueue(state.id);
    }
    return this.toRacpTurn(state, turn);
  }

  private renumberQueue(state: SessionState): void {
    this.queue.list(state.id).forEach((record, index) => {
      const turn = state.turns.get(record.id);
      if (turn) turn.queuePosition = index + 1;
    });
  }

  private afterApproval(state: SessionState, turnId: string | undefined): void {
    const turn = turnId ? state.turns.get(turnId) : undefined;
    if (turn && turn.status === "waiting_approval" && this.approvals.list(state.id).length === 0) {
      turn.status = "running";
    }
    if (state.status === "waiting_permission" && this.approvals.list(state.id).length === 0) {
      state.status = state.activeTurnId ? "running" : "idle";
    }
  }

  private async syncPendingApprovals(state: SessionState): Promise<void> {
    await this.approvals.syncPendingTools(state.id, {
      turnId: state.activeTurnId ?? "",
      revision: state.revision,
      lifetimeMs: this.approvalLifetime(state),
      allowSession: this.allowRemoteSessionGrants,
    });
  }

  private approvalLifetime(state: SessionState): number {
    return state.remoteSubscribers > 0 ? this.policy.approvalLifetimeMs : this.localApprovalLifetimeMs;
  }

  private applyStatus(state: SessionState, status: AgentStatus): void {
    if (status.isRunning) {
      state.status = status.pendingToolConfirmations > 0 ? "waiting_permission" : "running";
    } else if (state.status === "running" || state.status === "waiting_permission") {
      state.status = "idle";
    }
    if (status.planningState) state.planningState = status.planningState;
  }

  private emit(
    state: SessionState,
    kind: Parameters<EventHub["publish"]>[0]["kind"],
    payload: unknown,
    meta: { turnId?: string; parentToolCallId?: string; nestedParentToolCallId?: string; agentName?: string },
  ): void {
    const durable = racpDurable(kind);
    if (durable) state.revision += 1;
    this.hub.publish({
      scope: "session",
      sessionId: state.id,
      ...(meta.turnId ? { turnId: meta.turnId } : {}),
      revision: state.revision,
      kind,
      ...(meta.parentToolCallId ? { parentToolCallId: meta.parentToolCallId } : {}),
      ...(meta.nestedParentToolCallId ? { nestedParentToolCallId: meta.nestedParentToolCallId } : {}),
      ...(meta.agentName ? { agentName: meta.agentName } : {}),
      payload: this.boundPayload(payload),
    });
  }

  private emitSessionChanged(state: SessionState): void {
    this.emit(state, "session.changed", { sessionId: state.id, status: state.status, planningState: state.planningState }, {});
    this.emitHostSessionChanged(state);
  }

  private emitHostSessionChanged(state: SessionState): void {
    this.hub.publish({
      scope: "host",
      sessionId: state.id,
      revision: state.revision,
      kind: "session.changed",
      payload: { sessionId: state.id, status: state.status, planningState: state.planningState },
    });
  }

  private boundPayload(payload: unknown): unknown {
    if (deltaStreamPayloadFits(payload, this.limits.maxFrameBytes)) return payload;
    const encoded = JSON.stringify(payload);
    if (encoded === undefined || encoded.length <= this.limits.maxFrameBytes) return payload;
    const record = (payload ?? {}) as { event?: { type?: string }; itemId?: string; itemType?: string };
    return {
      truncated: true,
      ...(record.itemType ? { itemType: record.itemType } : {}),
      ...(record.itemId ? { itemId: record.itemId } : {}),
      event: record.event ? { type: record.event.type } : undefined,
      preview: Array.from(encoded.slice(0, 2_000)).join(""), // Detach the slice so V8 can release the full JSON.
    };
  }

  private itemFromEvent(
    event: AgentEvent,
    envelope: AgentEventEnvelope,
    turnId: string | undefined,
    status: "streaming" | "completed",
    itemType: RacpItemType,
  ): RacpItemSummary {
    let id: string;
    let content: unknown;
    switch (event.type) {
      case "message_start":
      case "message_end":
        id = event.message.id;
        content = event.message;
        break;
      case "tool_start":
        id = event.toolCallId;
        content = { toolCallId: event.toolCallId, toolName: event.toolName, args: event.args };
        break;
      case "tool_end":
        id = event.toolCallId;
        content = { toolCallId: event.toolCallId, result: event.result, isError: event.isError ?? false };
        break;
      case "compaction_start":
        id = `compaction:${turnId ?? envelope.ts}`;
        content = { reason: event.reason };
        break;
      case "compaction_end":
        id = event.mark?.id ?? `compaction:${turnId ?? envelope.ts}`;
        content = { reason: event.reason, ok: event.ok, mark: event.mark };
        break;
      default:
        id = this.ids.next("item");
        content = event;
    }
    return {
      id,
      turnId: turnId ?? "",
      itemType,
      status,
      createdAt: new Date(envelope.ts).toISOString(),
      ...(envelope.parentToolCallId ? { parentToolCallId: envelope.parentToolCallId } : {}),
      ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
      ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
      content,
    };
  }

  private inputFromAsktool(
    request: AskToolRequest,
    state: SessionState,
    turnId: string,
    envelope: AgentEventEnvelope,
  ): RacpInputRequest {
    return {
      id: request.requestId,
      sessionId: state.id,
      turnId,
      expiresAt: new Date(this.clock.now() + this.approvalLifetime(state)).toISOString(),
      ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
      ...(envelope.parentToolCallId ? { parentToolCallId: envelope.parentToolCallId } : {}),
      ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
      questions: request.questions.map((question, index) => ({
        id: `${request.requestId}:${index}`,
        question: question.question,
        // RACP v1 keeps answer choices as labels; the desktop-only description
        // remains local to the inline asktool card.
        options: question.options.map(askToolOptionLabel),
        multiSelect: question.multiSelect ?? false,
      })),
    };
  }

  private toRacpSession(summary: SessionSummary, state: SessionState): RacpSession {
    return {
      id: summary.id,
      title: summary.title,
      ...(summary.projectId ? { projectId: summary.projectId } : {}),
      ...(summary.workspaceLabel ? { workspaceLabel: summary.workspaceLabel } : {}),
      mode: summary.mode,
      status: state.status,
      planningState: state.planningState,
      permissionMode: summary.permissionMode,
      ...(state.activeTurnId ? { activeTurnId: state.activeTurnId } : {}),
      queuedTurnIds: this.queue.list(summary.id).map((record) => record.id),
      revision: state.revision,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
    };
  }

  private toRacpTurn(state: SessionState, turn: TurnRecord): RacpTurn {
    const position = turn.status === "queued" ? this.queue.position(state.id, turn.id) : undefined;
    return {
      id: turn.id,
      sessionId: turn.sessionId,
      status: turn.status,
      admission: turn.admission,
      ...(position ? { queuePosition: position } : {}),
      effectivePermissionMode: turn.effectivePermissionMode,
      ...(turn.idempotencyKey ? { idempotencyKey: turn.idempotencyKey } : {}),
      ...(turn.startedAt ? { startedAt: turn.startedAt } : {}),
      ...(turn.endedAt ? { endedAt: turn.endedAt } : {}),
      ...(turn.error ? { error: turn.error } : {}),
    };
  }

  private ensureTurn(state: SessionState, turnId: string): TurnRecord {
    let turn = state.turns.get(turnId);
    if (!turn) {
      turn = {
        id: turnId,
        sessionId: state.id,
        status: "queued",
        admission: "reject_if_busy",
        effectivePermissionMode: state.permissionMode,
      };
      state.turns.set(turnId, turn);
      this.turnIndex.set(turnId, state.id);
      while (state.turns.size > MAX_TURNS_PER_SESSION) {
        const oldest = state.turns.keys().next().value;
        if (oldest === undefined || oldest === state.activeTurnId) break;
        state.turns.delete(oldest);
        this.turnIndex.delete(oldest);
      }
    }
    return turn;
  }

  private resolveTurnId(state: SessionState, runtimeTurnId: string): string {
    const alias = this.runtimeAliases.get(runtimeTurnId);
    if (alias) return alias;
    // prompt() can emit events before returning its runtime id. The starting
    // record has already left the queue; the new head belongs to another turn.
    const starting = this.startingQueuedTurns.get(state.id);
    if (starting && !starting.runtimeTurnId && !state.turns.has(runtimeTurnId)) {
      starting.runtimeTurnId = runtimeTurnId;
      this.runtimeAliases.set(runtimeTurnId, starting.id);
      return starting.id;
    }
    return runtimeTurnId;
  }

  private stateForTurn(turnId: string): SessionState {
    const sessionId = this.turnIndex.get(turnId);
    if (!sessionId) throw racpError("NOT_FOUND", `turn ${turnId} is unknown`);
    return this.state(sessionId);
  }

  private sessionOfResult(approvalId: string): string {
    for (const state of this.states.values()) {
      if (this.approvals.result(approvalId) && state.turns.size >= 0) return state.id;
    }
    throw racpError("NOT_FOUND", `approval ${approvalId} is unknown`);
  }

  private isBusy(state: SessionState): boolean {
    return this.isOccupied(state) || this.queue.size(state.id) > 0 || !!this.runtime.isWaitingForResults?.(state.id);
  }

  /** The session cannot start a turn right now, queue aside. */
  private isOccupied(state: SessionState): boolean {
    return this.hasActiveTurn(state) || state.planningState === "awaiting_approval" ||
      (this.runtime.isBusy?.(state.id) ?? false);
  }

  private hasActiveTurn(state: SessionState): boolean {
    return findActiveTurn(state) !== undefined;
  }

  private rememberIdempotency(key: string, entry: IdempotencyEntry): void {
    this.idempotency.set(key, entry);
    while (this.idempotency.size > MAX_IDEMPOTENCY_ENTRIES) {
      const oldest = this.idempotency.keys().next().value;
      if (oldest === undefined) break;
      this.idempotency.delete(oldest);
    }
  }

  private requireRole(principal: Principal, operation: RacpOperation): void {
    if (!rolesAllowOperation(principal.roles, operation)) {
      throw racpError("FORBIDDEN", `principal lacks the role for ${operation}`);
    }
  }

  private async requireSession(sessionId: string): Promise<SessionSummary> {
    const summary = await this.sessions.get(sessionId);
    if (!summary) throw racpError("NOT_FOUND", `session ${sessionId} is unknown`);
    return summary;
  }

  private state(sessionId: string): SessionState {
    let state = this.states.get(sessionId);
    if (!state) this.states.set(sessionId, (state = createSessionState(sessionId)));
    return state;
  }
}

function racpDurable(kind: Parameters<EventHub["publish"]>[0]["kind"]): boolean {
  return kind !== "turn.activity" && kind !== "item.delta" && kind !== "tool.progress" && kind !== "terminal.output";
}

function highestRole(roles: RacpRole[]): RacpRole {
  if (roles.includes("owner")) return "owner";
  if (roles.includes("controller")) return "controller";
  if (roles.includes("approver")) return "approver";
  return "viewer";
}

function requireSessionId(sessionId: string | undefined): string {
  if (!sessionId) throw racpError("INVALID_ARGUMENT", "sessionId is required");
  return sessionId;
}


export type { UiMessage };

/** Bounded attempts to fold a promoted entry into the turn that just started. */
const PROMOTED_DELIVERY_ATTEMPTS = 8;
/** Gap between those attempts: the runtime accepts input once its run is live. */
const PROMOTED_DELIVERY_RETRY_MS = 150;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
