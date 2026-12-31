import { RACP_ACTIVE_TURN_STATUSES, type AgentEventEnvelope, type RacpPermissionMode, type RacpTurn } from "@pi-desktop/shared";
import type { EventHub } from "./event-log.js";
import type { ComposerReferences, Principal } from "./ports.js";

export type TurnRecord = RacpTurn & ComposerReferences & {
  compacting?: boolean;
  /** A queued input consumed by another turn cannot be canceled retroactively. */
  deliveredIntoTurnId?: string;
  /** This input is being delivered or awaits its durable transcript acknowledgement. */
  deliveryPending?: boolean;
  /** Runtime accepted promoted input; queue removal awaits transcript durability. */
  deliveryObserved?: boolean;
  /** Target turn has ended the user message; persistence acknowledgement may follow. */
  deliveryFinished?: boolean;
  deliveryTurnId?: string;
  /** The runtime's own turn id when it differs from the RACP id (queued turns). */
  runtimeTurnId?: string;
  principalSubject?: string;
  /** Host-enforced ceiling of the admitting principal (spec §7.3). */
  permissionCeiling?: RacpPermissionMode;
  /** Caller allowed to deliver this promoted input into the active turn. */
  priorityPrincipal?: Pick<Principal, "subject" | "pairedDevice">;
};

export function updateTurnCompaction(turn: TurnRecord | undefined, envelope: AgentEventEnvelope): boolean {
  if (!turn || envelope.parentToolCallId || envelope.nestedParentToolCallId) return false;
  const { event } = envelope;
  const wasCompacting = turn.compacting;
  if (event.type === "status") turn.compacting = event.status.activity?.phase === "compacting";
  else if (event.type === "compaction_start") turn.compacting = true;
  else if (event.type === "compaction_end") turn.compacting = false;
  return wasCompacting === true && !turn.compacting;
}

export function isActive(status: RacpTurn["status"]): boolean {
  return RACP_ACTIVE_TURN_STATUSES.includes(status);
}

/** A turn that can no longer change: canceled or settled by its own run. */
export function isTerminal(status: RacpTurn["status"]): boolean {
  return !isActive(status) && status !== "queued";
}

export function findActiveTurn(state: { activeTurnId?: string; turns: ReadonlyMap<string, TurnRecord> } | undefined): TurnRecord | undefined {
  const turn = state?.activeTurnId ? state.turns.get(state.activeTurnId) : undefined;
  return turn && isActive(turn.status) ? turn : undefined;
}

/** The RACP event kind that publishes one terminal turn state. */
export function turnEventKindForStatus(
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
