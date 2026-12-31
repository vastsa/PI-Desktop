import Type from "typebox";

import type { AgentEvent } from "../types.js";
import type { RacpItemType } from "./core.js";

type Static<T extends Type.TSchema> = Type.Static<T>;

export const RACP_EVENT_SCOPES = ["session", "host"] as const;
export const RacpEventScopeSchema = Type.Union([Type.Literal("session"), Type.Literal("host")]);

export const RACP_EVENT_KINDS = [
  "session.created",
  "session.changed",
  "session.archived",
  "host.changed",
  "turn.queued",
  "turn.started",
  "turn.completed",
  "turn.interrupted",
  "turn.failed",
  "turn.canceled",
  "turn.activity",
  "item.started",
  "item.delta",
  "item.completed",
  "tool.progress",
  "terminal.changed",
  "terminal.output",
  "approval.requested",
  "approval.resolved",
  "input.requested",
  "input.resolved",
  "resync.required",
] as const;
export type RacpEventKind = (typeof RACP_EVENT_KINDS)[number];
export const RacpEventKindSchema = Type.Union([Type.Literal("session.created"), Type.Literal("session.changed"), Type.Literal("session.archived"), Type.Literal("host.changed"), Type.Literal("turn.queued"), Type.Literal("turn.started"), Type.Literal("turn.completed"), Type.Literal("turn.interrupted"), Type.Literal("turn.failed"), Type.Literal("turn.canceled"), Type.Literal("turn.activity"), Type.Literal("item.started"), Type.Literal("item.delta"), Type.Literal("item.completed"), Type.Literal("tool.progress"), Type.Literal("terminal.changed"), Type.Literal("terminal.output"), Type.Literal("approval.requested"), Type.Literal("approval.resolved"), Type.Literal("input.requested"), Type.Literal("input.resolved"), Type.Literal("resync.required")]);

/**
 * Ephemeral kinds are delivered live, never sequenced, never replayed, and
 * never counted against the replay window (spec §5.3, §8). Everything else
 * is durable and carries a `sequence`.
 */
export const RACP_EPHEMERAL_EVENT_KINDS: readonly RacpEventKind[] = [
  "turn.activity",
  "item.delta",
  "tool.progress",
  "terminal.output",
];

export function isDurableEventKind(kind: RacpEventKind): boolean {
  return !RACP_EPHEMERAL_EVENT_KINDS.includes(kind);
}

export const RacpEventEnvelopeSchema = Type.Object({
  eventId: Type.String({ minLength: 1 }),
  scope: RacpEventScopeSchema,
  sessionId: Type.Optional(Type.String()),
  turnId: Type.Optional(Type.String()),
  epoch: Type.String({ minLength: 1 }),
  /** Present on durable events only. */
  sequence: Type.Optional(Type.Integer({ minimum: 1 })),
  /** Present on ephemeral events only: the last durable sequence they follow. */
  afterSequence: Type.Optional(Type.Integer({ minimum: 0 })),
  revision: Type.Integer({ minimum: 0 }),
  kind: RacpEventKindSchema,
  occurredAt: Type.String(),
  parentToolCallId: Type.Optional(Type.String()),
  nestedParentToolCallId: Type.Optional(Type.String()),
  agentName: Type.Optional(Type.String()),
  payload: Type.Unknown(),
});
export type RacpEventEnvelope = Static<typeof RacpEventEnvelopeSchema>;

/**
 * Structural rule that JSON Schema cannot express: a durable event carries
 * `sequence` and no `afterSequence`; an ephemeral event the reverse.
 */
export function eventEnvelopeSequencingIsValid(envelope: RacpEventEnvelope): boolean {
  const durable = isDurableEventKind(envelope.kind);
  const hasSequence = typeof envelope.sequence === "number";
  const hasAfter = typeof envelope.afterSequence === "number";
  return durable ? hasSequence && !hasAfter : hasAfter && !hasSequence;
}

// ---------------------------------------------------------------------------
// Local event mapping (spec §5.3)
// ---------------------------------------------------------------------------

export type RacpEventMapping = {
  kind: RacpEventKind;
  durable: boolean;
  itemType?: RacpItemType;
};

/**
 * Fixed mapping from the shared normalized `AgentEvent` to the RACP kind.
 * `turn.completed` maps to the local `agent_end`, never to `turn_end`, which
 * only closes one model round. The caller says whether the Host recorded the
 * turn as aborted or stopped so `agent_end` becomes `turn.interrupted`.
 */
export function racpKindForAgentEvent(
  type: AgentEvent["type"],
  options: { interrupted?: boolean } = {},
): RacpEventMapping {
  switch (type) {
    case "agent_start":
      return { kind: "turn.started", durable: true };
    case "agent_end":
      return { kind: options.interrupted ? "turn.interrupted" : "turn.completed", durable: true };
    case "error":
      return { kind: "turn.failed", durable: true };
    case "usage":
    case "turn_start":
    case "request_idle":
    case "turn_end":
    case "subagent_usage":
    case "status":
      return { kind: "turn.activity", durable: false };
    case "message_start":
      return { kind: "item.started", durable: true, itemType: "message" };
    case "message_update":
      return { kind: "item.delta", durable: false, itemType: "message" };
    case "message_end":
    case "user_message_persisted":
      return { kind: "item.completed", durable: true, itemType: "message" };
    case "tool_start":
      return { kind: "item.started", durable: true, itemType: "tool" };
    case "tool_update":
      return { kind: "tool.progress", durable: false, itemType: "tool" };
    case "tool_end":
      return { kind: "item.completed", durable: true, itemType: "tool" };
    case "compaction_start":
      return { kind: "item.started", durable: true, itemType: "compaction" };
    case "compaction_end":
      return { kind: "item.completed", durable: true, itemType: "compaction" };
    case "planning_state":
    case "expert_confirmation_resolved":
    case "session_task_changed":
      return { kind: "session.changed", durable: true };
    case "tool_permission_request":
      return { kind: "approval.requested", durable: true };
    case "asktool_request":
    case "expert_confirmation_request":
      return { kind: "input.requested", durable: true };
    default: {
      const exhaustive: never = type;
      throw new Error(`unmapped agent event type: ${String(exhaustive)}`);
    }
  }
}

/** Every local `AgentEvent.type`, for completeness tests and generators. */
export const LOCAL_AGENT_EVENT_TYPES: readonly AgentEvent["type"][] = [
  "agent_start", "agent_end",
  "request_idle",
  "turn_start",
  "turn_end",
  "usage",
  "subagent_usage",
  "message_start",
  "message_update",
  "message_end",
  "user_message_persisted",
  "tool_start",
  "tool_update",
  "tool_end",
  "planning_state",
  "tool_permission_request",
  "asktool_request",
  "expert_confirmation_request",
  "expert_confirmation_resolved",
  "session_task_changed",
  "compaction_start",
  "compaction_end",
  "error",
  "status",
];
