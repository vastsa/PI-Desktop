import { RACP_ACTIVE_TURN_STATUSES, type RacpPermissionMode, type RacpTurn } from "@pi-desktop/shared";

export type TurnRecord = RacpTurn & {
  /** A queued input consumed by another turn cannot be canceled retroactively. */
  deliveredIntoTurnId?: string;
  /** Only this input is reserved while runtime delivery is in flight. */
  deliveryPending?: boolean;
  /** The runtime's own turn id when it differs from the RACP id (queued turns). */
  runtimeTurnId?: string;
  principalSubject?: string;
  /** Host-enforced ceiling of the admitting principal (spec §7.3). */
  permissionCeiling?: RacpPermissionMode;
};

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
