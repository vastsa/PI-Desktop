import {
  effectiveRemotePermissionMode,
  remotePermissionCeiling,
  type RacpPermissionMode,
  type RacpPolicy,
} from "@pi-desktop/shared";
import type { Principal } from "./ports.js";

export function turnPermissionPolicy(
  sessionMode: RacpPermissionMode,
  policy: RacpPolicy,
  principal: Principal,
) {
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
