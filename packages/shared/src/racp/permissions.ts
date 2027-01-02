import type { RacpPermissionMode } from "./core.js";
import type { RacpPolicy } from "./initialize.js";

// ---------------------------------------------------------------------------
// Remote permission ceiling (spec §7.3, security §4.3)
// ---------------------------------------------------------------------------

const PERMISSION_MODE_RANK: Record<RacpPermissionMode, number> = {
  ask: 0,
  "accept-edits": 1,
  auto: 2,
};

export type RacpCeilingInput = {
  sessionMode: RacpPermissionMode;
  policy: Pick<RacpPolicy, "remoteMaxPermissionMode" | "applyCeilingToPairedDevices">;
  /** True for the SSH-paired desktop device that owns the Host. */
  pairedDevice: boolean;
  /** True when the principal holds `approver` and Host policy lets approvers
   * use the session's own mode. */
  approverOverride: boolean;
};

/**
 * The ceiling the Host must hold a remote-initiated turn to, or `undefined`
 * when the principal is exempt. Host-core applies it to every tool decision
 * of that turn, against the session mode current at the decision.
 */
export function remotePermissionCeiling(
  input: Omit<RacpCeilingInput, "sessionMode">,
): RacpPermissionMode | undefined {
  const exempt =
    (input.pairedDevice && !input.policy.applyCeilingToPairedDevices) || input.approverOverride;
  return exempt ? undefined : input.policy.remoteMaxPermissionMode;
}

/**
 * The mode a remote-initiated turn actually runs under: the lower of the
 * session mode and the ceiling, unless the principal is exempt.
 */
export function effectiveRemotePermissionMode(input: RacpCeilingInput): RacpPermissionMode {
  const ceiling = remotePermissionCeiling(input);
  if (!ceiling) return input.sessionMode;
  return PERMISSION_MODE_RANK[input.sessionMode] <= PERMISSION_MODE_RANK[ceiling]
    ? input.sessionMode
    : ceiling;
}

/** Whether `requested` allows more without a prompt than `current` does. */
export function raisesPermissionMode(current: RacpPermissionMode, requested: RacpPermissionMode): boolean {
  return PERMISSION_MODE_RANK[requested] > PERMISSION_MODE_RANK[current];
}
