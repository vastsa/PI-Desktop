import type { ModelSwitchStatus } from "@pi-desktop/shared";

/** A late queued acknowledgement cannot demote an applied event. */
export function mergeModelSwitchStatus(current: ModelSwitchStatus | undefined, next: ModelSwitchStatus): ModelSwitchStatus {
  if (!current || current.turnId !== next.turnId) return next;
  if (current.version > next.version) return current;
  if (current.version < next.version) return next;
  if (current.state === "applied" || current.state === "failed") return current;
  if (current.state === "queued" && next.state === "unknown") return current;
  return next;
}
