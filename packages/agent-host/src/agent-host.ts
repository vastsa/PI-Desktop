import type {
  AgentEvent,
  AgentEventEnvelope,
  AgentPromptAttachment,
  AgentStatus,
  AskToolRequest,
  PlanningStateEvent,
  RacpApprovalRequest,
  RacpApprovalResponse,
  RacpApprovalResult,
  RacpCursor,
  RacpInputRequest,
  RacpInputResponse,
  RacpItemSummary,
  RacpItemType,
  RacpLimits,
  RacpOperation,
  RacpPermissionMode,
  RacpPolicy,
  RacpRequestContext,
  RacpRole,
  RacpSession,
  RacpSessionSnapshot,
  RacpTurn,
  RacpTurnAdmission,
  UiMessage,
  VoiceOrigin,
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
  TRUSTED_MODE_ORIGIN,
  TRUSTED_MODE_RESUME,
  TRUSTED_BACKGROUND_CONTINUATION,
  QUEUED_MODE_INTERLUDE,
  DESKTOP_PRINCIPAL_SUBJECT,
  type TrustedBackgroundContinuation,
  type TrustedModeOrigin,
  type TrustedModeResume,
  MemoryQueueStore,
  RandomIds,
  SystemClock,
  type Clock,
  type IdSource,
  type Principal,
  type QueuePromotion,
  type QueueReorderDirection,
  type QueueStore,
  type QueuedModeMetadata,
  type QueuedTurnRecord,
  type QueuedTurnSkipped,
  type RuntimePort,
  type SessionPort,
  type SessionSummary,
} from "./ports.js";
import { TRUSTED_LAN_WEBUI_TURN, turnPermissionPolicy } from "./turn-permissions.js";
import { hashInput, stagedQueuedError, TurnQueue } from "./turn-queue.js";
export { hashInput } from "./turn-queue.js";
import { createSessionState, type SessionState } from "./session-state.js";
import { findActiveTurn, isActive, isTerminal, type TurnRecord } from "./turn-state.js";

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
  /** Called after any change to a session's queue, with the new entries. */
  onQueueChange?: (sessionId: string, entries: QueueEntryView[]) => void;
  /** Called once after an unavailable-mode entry has left the durable queue. */
  onQueuedTurnSkipped?: (event: QueuedTurnSkipped) => void;
};

/** A queued turn together with the prompt it will send. */
export type QueueEntryView = QueuedModeMetadata & {
  createdAt: number;
  turn: RacpTurn;
  content: string;
  startGoal?: boolean;
  sessionMessageId?: string;
  userMessageId?: string;
  voiceOrigin?: VoiceOrigin;
  attachments?: AgentPromptAttachment[];
  /** Set only for promoted entries; entries are already in delivery order. */
  priority?: number;
};

export type StartTurnParams = {
  /** In-process only; a Host-started mode run continuation never queues. */
  [TRUSTED_MODE_ORIGIN]?: TrustedModeOrigin;
  [TRUSTED_MODE_RESUME]?: TrustedModeResume;
  /** With approval authority, offer queued work a turn, then continue if idle. */
  afterQueuedInterlude?: boolean;
  /** A trusted parent continuation takes one turn before any remaining queued work. */
  resumeAfterSingle?: boolean;
  [TRUSTED_BACKGROUND_CONTINUATION]?: TrustedBackgroundContinuation;
  [TRUSTED_LAN_WEBUI_TURN]?: true;
  sessionId: string;
  idempotencyKey?: string;
  /** Main-private identity captured when authorizing a Live work scope. */
  expectedWorkspaceIdentity?: string | null;
  admission?: RacpTurnAdmission;
  input: QueuedModeMetadata & {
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

export type StartTurnResult = { accepted: true; turn: RacpTurn; cursor: RacpCursor };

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

function queuedModeMetadata(input: QueuedModeMetadata): QueuedModeMetadata {
  return {
    ...(input.queuedModeId === undefined ? {} : { queuedModeId: input.queuedModeId }),
    ...(input.queuedStaged === undefined ? {} : { queuedStaged: input.queuedStaged }),
  };
}

const MAX_IDEMPOTENCY_ENTRIES = 2000;
const MAX_TURNS_PER_SESSION = 200;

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
  private readonly onQueueChange?: (sessionId: string, entries: QueueEntryView[]) => void;
  private readonly onQueuedTurnSkipped?: AgentHostOptions["onQueuedTurnSkipped"];
  private readonly states = new Map<string, SessionState>();
  private readonly turnIndex = new Map<string, string>();
  private readonly runtimeAliases = new Map<string, string>();
  /** The dequeued turn whose runtime prompt acknowledgement is still pending. */
  private readonly startingQueuedTurns = new Map<string, TurnRecord>();
  private readonly startingStagedTurns = new Set<string>();
  private readonly idempotency = new Map<string, IdempotencyEntry>();
  private readonly draining = new Set<string>();
  /** A pass that arrived while one was running: the queue must be looked at again. */
  private readonly drainPending = new Set<string>();
  private readonly admissions = new Map<string, Promise<void>>();

  constructor(options: AgentHostOptions) {
    this.runtime = options.runtime;
    this.sessions = options.sessions;
    this.clock = options.clock ?? new SystemClock();
    this.ids = options.ids ?? new RandomIds();
    this.limits = {
      ...RACP_DEFAULT_LIMITS,
      ...options.limits,
      maxQueuedTurnsPerSession: Math.min(
        options.limits?.maxQueuedTurnsPerSession ?? RACP_DEFAULT_LIMITS.maxQueuedTurnsPerSession,
        RACP_DEFAULT_LIMITS.maxQueuedTurnsPerSession,
      ),
    };
    this.policy = { ...RACP_DEFAULT_POLICY, ...options.policy };
    this.localApprovalLifetimeMs = options.localApprovalLifetimeMs ?? 120_000;
    this.allowRemoteSessionGrants = options.allowRemoteSessionGrants ?? false;
    this.snapshotItems = options.snapshotItems ?? 50;
    this.onQueueChange = options.onQueueChange;
    this.onQueuedTurnSkipped = options.onQueuedTurnSkipped;
    this.hub = new EventHub({ clock: this.clock, ids: this.ids, limits: this.limits });
    this.queue = new TurnQueue(options.queueStore ?? new MemoryQueueStore(), this.limits.maxQueuedTurnsPerSession);
    this.approvals = new ApprovalBroker(options.approvals, this.clock);
  }

  /** Restore persisted queue records; every restored session starts held. */
  async start(): Promise<void> {
    await this.queue.restore();
    this.hub.startExpiring();
  }

  dispose(): void {
    this.hub.dispose();
  }

  /**
   * Release what the Host keeps for a deleted session: its event log and turn
   * records. Callers do this after the session is gone and its runtime disposed.
   */
  forgetSession(sessionId: string): void {
    this.hub.forget(sessionId);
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
      case "message_start":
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
          turnId: turn?.id ?? turnId ?? "",
          revision: state.revision + 1,
          lifetimeMs: this.approvalLifetime(state),
          allowSession: this.allowRemoteSessionGrants,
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
    const state = this.state(summary.id);
    state.permissionMode = summary.permissionMode;
    await this.syncPendingApprovals(state);
    const role = params.role ?? highestRole(principal.roles);
    if (!principal.roles.includes(role) && !principal.roles.includes("owner")) {
      throw racpError("FORBIDDEN", `principal does not hold the ${role} role`);
    }
    if (role === "controller" || role === "owner") {
      this.queue.resume(state.id);
      void this.drain(state.id);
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

  async startTurn(principal: Principal, params: StartTurnParams): Promise<StartTurnResult> {
    this.requireRole(principal, "turn/start");
    const stagedAtRequest = this.stagedAtRequest(params);
    return this.withAdmission(params.sessionId, async () => {
      if (params[TRUSTED_MODE_ORIGIN] && params.afterQueuedInterlude && !params.resumeAfterSingle) {
        if (params[TRUSTED_MODE_ORIGIN] === "approval" && principal.pairedDevice && principal.subject === DESKTOP_PRINCIPAL_SUBJECT) {
          this.queue.resumeOrdinaryDesktop(params.sessionId);
        }
        await this.drainAdmitted(params.sessionId);
      }
      return this.startTurnAdmitted(principal, params, stagedAtRequest);
    });
  }

  /** Append to the shared Host queue even when no turn is currently running. */
  async enqueueTurn(principal: Principal, params: StartTurnParams, onAccepted?: (promote: () => Promise<void>) => Promise<void>): Promise<StartTurnResult> {
    this.requireRole(principal, "turn/start");
    const stagedAtRequest = this.stagedAtRequest(params);
    const result = await this.withAdmission(params.sessionId, () =>
      this.startTurnAdmitted(principal, params, stagedAtRequest, true, onAccepted));
    await this.drain(params.sessionId);
    return {
      ...result,
      turn: this.getTurn(result.turn.id),
      cursor: this.hub.stream(params.sessionId).cursor(),
    };
  }

  /** A request arriving during handoff must not gain a slot merely by waiting for admission. */
  private stagedAtRequest(params: StartTurnParams): boolean {
    return params.input.queuedStaged === true &&
      (this.queue.hasStaged(params.sessionId) || this.startingStagedTurns.has(params.sessionId));
  }

  private async startTurnAdmitted(
    principal: Principal,
    params: StartTurnParams,
    stagedAtRequest: boolean,
    forceQueue = false,
    onQueued?: (promote: () => Promise<void>) => Promise<void>,
  ): Promise<StartTurnResult> {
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
      const queued = this.queue.list(state.id).find((record) =>
        record.principalSubject === principal.subject && record.idempotencyKey === idempotencyKey);
      const original = remembered ?? queued;
      if (original) {
        if (original.inputHash !== inputHash) {
          throw racpError("IDEMPOTENCY_CONFLICT", "the idempotency key was reused with different input");
        }
        const turn = (remembered && state.turns.get(remembered.turnId)) ?? (queued && this.ensureTurn(state, queued.id));
        if (turn) return { accepted: true, turn: this.toRacpTurn(state, turn), cursor: this.hub.stream(state.id).cursor() };
      }
    }
    const expected = params.context.expectedRevision;
    if (typeof expected === "number" && expected !== state.revision) {
      throw racpError("CONFLICT", "expected session revision is stale", {
        details: { expectedRevision: expected, revision: state.revision },
      });
    }
    const { effectivePermissionMode, permissionCeiling } = turnPermissionPolicy(
      summary.permissionMode, this.policy, principal,
      summary.mode === "agent" && params[TRUSTED_LAN_WEBUI_TURN] === true,
    );
    const admission: RacpTurnAdmission = forceQueue ? "queue" : params.admission ?? "reject_if_busy";
    const modeOrigin = params[TRUSTED_MODE_ORIGIN];
    if (params.input.queuedStaged && (stagedAtRequest || this.queue.hasStaged(state.id))) throw stagedQueuedError();
    const busy = modeOrigin && (params.afterQueuedInterlude || params.resumeAfterSingle)
      ? this.isOccupied(state)
      : this.isBusy(state);
    const backgroundContinuation = params[TRUSTED_BACKGROUND_CONTINUATION];
    if ((modeOrigin || backgroundContinuation) && (busy || forceQueue)) {
      // Queued user input goes first; its turn continues the run when it ends.
      throw racpError("AGENT_BUSY", "the session already has an active or queued turn");
    }
    let turn: TurnRecord;
    if (busy || forceQueue) {
      if (admission === "reject_if_busy") {
        throw racpError("AGENT_BUSY", "the session already has an active turn");
      }
      const record: QueuedTurnRecord = {
        id: this.ids.next("turn"),
        sessionId: state.id,
        principalSubject: principal.subject,
        content: params.input.text,
        startGoal: params.input.startGoal === true,
        ...queuedModeMetadata(params.input),
        ...(params.input.sessionMessageId ? { sessionMessageId: params.input.sessionMessageId } : {}),
        ...(params.input.userMessageId ? { userMessageId: params.input.userMessageId } : {}),
        ...(params.input.voiceOrigin ? { voiceOrigin: params.input.voiceOrigin } : {}),
        ...(params.input.attachments ? { attachments: params.input.attachments } : {}),
        effectivePermissionMode,
        ...(permissionCeiling ? { permissionCeiling } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        inputHash,
        createdAt: this.clock.now(),
      };
      const position = await this.queue.push(record);
      turn = this.ensureTurn(state, record.id);
      turn.status = "queued";
      turn.admission = "queue";
      turn.queuePosition = position;
      turn.effectivePermissionMode = effectivePermissionMode;
      turn.permissionCeiling = permissionCeiling;
      turn.idempotencyKey = idempotencyKey;
      turn.principalSubject = principal.subject;
      this.emit(state, "turn.queued", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
      this.notifyQueue(state.id);
      // Only a newly durable entry triggers acceptance side effects, never a retry.
      await onQueued?.(async () => {
        if (!(await this.queue.promote(state.id, record.id))) {
          throw racpError("CONFLICT", "the turn is already prioritized");
        }
        this.afterQueueMove(state, record.id);
      });
    } else {
      const started = await this.runtime.prompt({
        ...(modeOrigin ? { [TRUSTED_MODE_ORIGIN]: modeOrigin } : {}),
        ...(modeOrigin === "host" && params[TRUSTED_MODE_RESUME]
          ? { [TRUSTED_MODE_RESUME]: params[TRUSTED_MODE_RESUME] } : {}),
        ...(backgroundContinuation ? { [TRUSTED_BACKGROUND_CONTINUATION]: backgroundContinuation } : {}),
        sessionId: state.id,
        content: params.input.text,
        ...(params.input.startGoal === undefined ? {} : { startGoal: params.input.startGoal }),
        ...queuedModeMetadata(params.input),
        ...(params.input.sessionMessageId ? { sessionMessageId: params.input.sessionMessageId } : {}),
        ...(params.input.userMessageId ? { userMessageId: params.input.userMessageId } : {}),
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
    }
    if (idempotencyKey) this.rememberIdempotency(`${principal.subject}|${idempotencyKey}`, {
      turnId: turn.id,
      inputHash,
      sessionId: state.id,
      ...(params.input.userMessageId ? { userMessageId: params.input.userMessageId } : {}),
      ...(params.input.voiceOrigin ? { voiceOrigin: params.input.voiceOrigin } : {}),
    });
    return { accepted: true, turn: this.toRacpTurn(state, turn), cursor: this.hub.stream(state.id).cursor() };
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
      record.userMessageId === userMessageId &&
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
    return this.withAdmission(state.id, async () => {
      const turn = state.turns.get(turnId)!;
      if (turn.deliveryPending || turn.deliveredIntoTurnId || turn.status !== "queued") {
        if (turn.status === "canceled" && !turn.deliveryPending && !turn.deliveredIntoTurnId) return this.toRacpTurn(state, turn);
        throw racpError("CONFLICT", "the queued message has already started; use Stop to stop the running turn");
      }
      return this.cancelQueued(state, turn);
    });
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

  /** Try one Desktop entry without promoting it or changing its stored intent. */
  async deliverQueuedTurn<T extends { accepted: boolean; turnId: string }>(
    principal: Principal, sessionId: string, turnId: string,
    deliver: (entry: QueuedTurnRecord) => Promise<T>,
  ): Promise<T> {
    this.requireRole(principal, "turn/prioritize");
    const state = this.stateForTurn(turnId);
    if (state.id !== sessionId) throw racpError("CONFLICT", "queue entry belongs to another session");
    const record = await this.withAdmission(sessionId, async () => {
      const turn = this.ensureTurn(state, turnId);
      const entry = this.queue.list(sessionId).find((row) => row.id === turnId);
      if (!entry || entry.principalSubject !== principal.subject || entry.permissionCeiling ||
        entry.sessionMessageId || entry.voiceOrigin || entry.idempotencyKey ||
        entry.queuedStaged ||
        entry.effectivePermissionMode !== state.permissionMode ||
        turn.deliveryPending || turn.deliveredIntoTurnId || turn.status !== "queued") {
        throw racpError("CONFLICT", "queue entry is not eligible for immediate delivery");
      }
      const active = findActiveTurn(state);
      if (active?.permissionCeiling || (active?.principalSubject && active.principalSubject !== principal.subject)) {
        throw racpError("CONFLICT", "the active turn has a different execution scope");
      }
      turn.deliveryPending = true;
      return entry;
    });
    let result: T | undefined;
    try {
      result = await deliver(record);
      return result;
    } finally {
      await this.withAdmission(sessionId, async () => {
        this.ensureTurn(state, turnId).deliveryPending = false;
        if (result?.accepted) {
          this.markDeliveredIntoAnotherTurn(state, turnId, result.turnId);
          await this.removeDeliveredInput(state, turnId);
        }
      });
      void this.drain(sessionId);
    }
  }

  /** Promote queued input and deliver it into the active turn when possible. */
  async prioritizeTurn(principal: Principal, turnId: string, prepare?: (record: QueuedTurnRecord) => Promise<QueuePromotion | undefined>): Promise<RacpTurn> {
    this.requireRole(principal, "turn/prioritize");
    const state = this.stateForTurn(turnId);
    const runtimeTurnId = await this.withAdmission(state.id, async () => {
      const turn = state.turns.get(turnId)!;
      if (turn.deliveryPending || turn.deliveredIntoTurnId || turn.status !== "queued") {
        throw racpError("CONFLICT", "only a queued turn can be prioritized");
      }
      const record = this.queue.list(state.id).find((entry) => entry.id === turnId);
      const action = prepare && record && !record.queuedStaged && record.principalSubject === principal.subject && !record.permissionCeiling &&
        !record.sessionMessageId && !record.voiceOrigin && !record.idempotencyKey ? await prepare(record) : undefined;
      if (!(await this.queue.promote(state.id, turn.id, action?.plainInput))) {
        throw racpError("CONFLICT", "the turn is already prioritized");
      }
      this.afterQueueMove(state, turn.id);
      if (await action?.replace?.()) return undefined;
      return this.activeRuntimeTurnId(state.id);
    });
    // Runtime delivery stays outside admission so slow steering cannot block
    // cancellation or admission of other inputs.
    if (runtimeTurnId) await this.deliverPromotedBlock(state, runtimeTurnId, principal);
    return this.toRacpTurn(state, this.ensureTurn(state, turnId));
  }

  /** The runtime id of a live turn, optionally limited to its admitting principal. */
  activeRuntimeTurnId(sessionId: string, subject?: string): string | undefined {
    const turn = findActiveTurn(this.states.get(sessionId));
    return turn && (subject === undefined || turn.principalSubject === subject) ? turn.runtimeTurnId ?? turn.id : undefined;
  }

  /** Only a local owner turn without a delegated ceiling may be replaced by Desktop. */
  canReplaceTurn(sessionId: string, turnId: string, subject: string): boolean {
    const turn = findActiveTurn(this.states.get(sessionId));
    return Boolean(turn && (turn.runtimeTurnId ?? turn.id) === turnId && !turn.permissionCeiling &&
      (turn.principalSubject === undefined || turn.principalSubject === subject));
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
    this.queue.resume(state.id);
    void this.drain(state.id);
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
      createdAt: record.createdAt,
      content: record.content,
      ...(record.startGoal ? { startGoal: true } : {}),
      ...queuedModeMetadata(record),
      ...(record.sessionMessageId ? { sessionMessageId: record.sessionMessageId } : {}),
      ...(record.userMessageId ? { userMessageId: record.userMessageId } : {}),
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

  /** An explicit local workflow decision can also release recovered ordinary input. */
  kick(sessionId: string, releaseRecoveredOrdinary = false): void {
    if (releaseRecoveredOrdinary) this.queue.resumeOrdinaryDesktop(sessionId);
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
        const headTurn = head ? this.ensureTurn(state, head.id) : undefined;
        if (headTurn?.deliveryPending) return;
        if (headTurn?.deliveredIntoTurnId) {
          if (!(await this.removeDeliveredInput(state, headTurn.id))) return;
          continue;
        }
        if (!head) return;
        const disposition = await this.runtime.queuedTurnDisposition?.(head);
        if (disposition === "hold" || (disposition === "interlude" && head.queuedStaged) || this.isOccupied(state)) return;
        if (typeof disposition === "object") {
          if (!(await this.queue.remove(sessionId, head.id))) return;
          const { modeId, errorCode } = disposition.skip;
          this.failQueuedTurn(state, this.ensureTurn(state, head.id), errorCode,
            `Queued message skipped: mode "${modeId}" is unavailable for this session`);
          this.onQueuedTurnSkipped?.({ ...disposition.skip, sessionId, queueEntryId: head.id });
          continue;
        }
        // Keep ownership of a staged slot across durable removal and the runtime handoff.
        if (head.queuedStaged) this.startingStagedTurns.add(sessionId);
        let turn: TurnRecord | undefined;
        try {
          const record = await this.queue.shift(sessionId);
          if (!record) return;
          turn = this.ensureTurn(state, record.id);
          turn.principalSubject = record.principalSubject;
          this.startingQueuedTurns.set(sessionId, turn);
          const started = await this.runtime.prompt({
            ...(disposition === "interlude" ? { [QUEUED_MODE_INTERLUDE]: true as const } : {}),
            sessionId,
            content: record.content,
            startGoal: record.startGoal === true,
            ...queuedModeMetadata(record),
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
          turn.queuePosition = undefined;
          turn.startedAt = turn.startedAt ?? new Date(this.clock.now()).toISOString();
          // The runtime may have already emitted both start and end before ack.
          if (!isTerminal(turn.status)) {
            if (!isActive(turn.status)) turn.status = "running";
            state.activeTurnId = turn.id;
            state.status = "running";
          }
          this.renumberQueue(state);
          this.notifyQueue(sessionId);
          // Normal promoted input can join the active turn (ADR 0265), but an
          // authorized interlude delivers only its own input before the stage.
          if (disposition !== "interlude") void this.deliverPromotedBlock(state, started.turnId);
          return;
        } catch (error) {
          if (!turn) throw error;
          const failure = error as { code?: string; errorCode?: string } | null;
          this.failQueuedTurn(state, turn, failure?.errorCode ?? failure?.code ?? "INTERNAL",
            error instanceof Error ? error.message : String(error));
        } finally {
          this.startingQueuedTurns.delete(sessionId);
          this.startingStagedTurns.delete(sessionId);
        }
      }
  }

  private failQueuedTurn(state: SessionState, turn: TurnRecord, code: string, message: string): void {
    turn.status = "failed";
    turn.queuePosition = undefined;
    turn.endedAt = new Date(this.clock.now()).toISOString();
    turn.error = { code, message, retriable: false, traceId: "" };
    this.emit(state, "turn.failed", { turn: this.toRacpTurn(state, turn) }, { turnId: turn.id });
    this.renumberQueue(state);
    this.notifyQueue(state.id);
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
  private async deliverPromotedBlock(state: SessionState, runtimeTurnId: string, principal?: Principal): Promise<void> {
    const steer = this.runtime.steer?.bind(this.runtime);
    if (!steer) return;
    for (let attempt = 0; attempt < PROMOTED_DELIVERY_ATTEMPTS; attempt += 1) {
      const head = await this.withAdmission(state.id, async () => {
        if (this.queue.isHeld(state.id)) return undefined;
        const record = this.queue.peek(state.id);
        // Receipt ledger inputs are immutable until their atomic Host claim;
        // never steer a preview into a turn that may still own a previous value.
        if (!record || record.priority === undefined || record.queuedStaged || record.startGoal || record.sessionMessageId) return undefined;
        if (this.activeRuntimeTurnId(state.id) !== runtimeTurnId) return undefined;
        const active = state.turns.get(state.activeTurnId!);
        const externalDesktopTurn = active?.principalSubject === undefined && active?.runtimeTurnId === undefined;
        // Immediate delivery accepts only the paired caller's own input.
        if (principal && (!principal.pairedDevice || record.principalSubject !== principal.subject)) return undefined;
        // Desktop turns require a caller because they have no module admission ceiling.
        if (externalDesktopTurn && !principal) return undefined;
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
        turn.deliveryPending = true;
        return record;
      });
      if (!head) return;
      let accepted = false;
      try {
        ({ accepted } = await steer({
          sessionId: state.id,
          turnId: runtimeTurnId,
          content: head.content,
          ...(head.userMessageId ? { userMessageId: head.userMessageId } : {}),
          ...(head.voiceOrigin ? { voiceOrigin: head.voiceOrigin } : {}),
          ...(head.attachments ? { attachments: head.attachments } : {}),
          principal: { subject: head.principalSubject, roles: ["controller"] },
        }));
      } catch {
        // The runtime adapter reports transport failures; leave refused input queued.
        accepted = false;
      }
      const cleaned = await this.withAdmission(state.id, async () => {
        const turn = this.ensureTurn(state, head.id);
        turn.deliveryPending = false;
        if (!accepted) return true;
        // Record acceptance before persistence: failed cleanup is never cancellation.
        this.markDeliveredIntoAnotherTurn(state, head.id, runtimeTurnId);
        return this.removeDeliveredInput(state, head.id);
      });
      // Completion may have tried to drain while this input was reserved.
      void this.drain(state.id);
      if (!cleaned) return;
      if (!accepted) await delay(PROMOTED_DELIVERY_RETRY_MS);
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
      const queued = this.queue.list(state.id).find((record) => record.id === turnId);
      turn = {
        id: turnId,
        sessionId: state.id,
        status: "queued",
        admission: queued ? "queue" : "reject_if_busy",
        effectivePermissionMode: queued?.effectivePermissionMode ?? state.permissionMode,
        idempotencyKey: queued?.idempotencyKey,
        principalSubject: queued?.principalSubject,
        permissionCeiling: queued?.permissionCeiling,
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
    return this.isOccupied(state) || this.queue.size(state.id) > 0;
  }

  /** The session cannot start a turn right now, queue aside. */
  private isOccupied(state: SessionState): boolean {
    return (
      this.hasActiveTurn(state) ||
      state.planningState === "awaiting_approval" ||
      (this.runtime.isBusy?.(state.id) ?? false)
    );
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

/** The RACP event kind that publishes one terminal turn state. */
function turnEventKindForStatus(
  status: RacpTurn["status"],
): Parameters<EventHub["publish"]>[0]["kind"] {
  switch (status) {
    case "completed":
      return "turn.completed";
    case "failed":
      return "turn.failed";
    case "interrupted":
      return "turn.interrupted";
    case "canceled":
      return "turn.canceled";
    default:
      throw new Error(`turn status ${status} is not terminal`);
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
