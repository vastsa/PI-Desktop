import {
  effectiveRemotePermissionMode,
  remotePermissionCeiling,
  type RacpPermissionMode,
  type RacpPolicy,
} from "@pi-desktop/shared";
import type { Principal } from "./ports.js";

/** In-process admission marker set by the authenticated LAN WebUI edge. */
export const TRUSTED_LAN_WEBUI_TURN: unique symbol = Symbol("pi-desktop.lanWebUiTurn");

export function turnPermissionPolicy(
  sessionMode: RacpPermissionMode,
  policy: RacpPolicy,
  principal: Principal,
  lanWebUi: boolean,
) {
  // The maximum ceiling leaves the live Desktop policy in charge of tools
  // while keeping the durable safeguards of a ceiling-bound turn.
  if (lanWebUi) return { effectivePermissionMode: sessionMode, permissionCeiling: "auto" as const };

  if (principal.local) return { effectivePermissionMode: sessionMode, permissionCeiling: undefined };

  const input = {
    policy,
    pairedDevice: principal.pairedDevice ?? false,
    approverOverride: principal.approverOverride ?? false,
  };
  return {
    effectivePermissionMode: effectiveRemotePermissionMode({ ...input, sessionMode }),
    permissionCeiling: remotePermissionCeiling(input),
  };
}
