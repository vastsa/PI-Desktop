export type SidebarSessionStatus =
  | "running"
  | "selected"
  | "completed"
  | "failed"
  | "permission";
export type SidebarSessionOutcome = Extract<
  SidebarSessionStatus,
  "completed" | "failed"
>;

export { latestSessionOutcomes } from "@pi-desktop/shared";

export function sidebarSessionStatus({
  running,
  selected,
  outcome,
  hasPendingPermission,
}: {
  running: boolean;
  selected: boolean;
  outcome?: "completed" | "failed";
  hasPendingPermission?: boolean;
}): SidebarSessionStatus | null {
  if (hasPendingPermission) return "permission";
  if (running) return "running";
  if (selected) return "selected";
  return outcome ?? null;
}

/** A live subagent keeps the row's running dot after the main turn ends. */
export function sidebarRowStatus(
  status: SidebarSessionStatus | null,
  hasRunningSubagent: boolean,
): SidebarSessionStatus | null {
  if (status === "permission") return "permission";
  if (hasRunningSubagent) return "running";
  return status;
}
