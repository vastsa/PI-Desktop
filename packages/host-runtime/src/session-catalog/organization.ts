import { projectPathKey, type LanOrganizationPatch } from "@pi-desktop/shared";

export type LanProjectMeta = { name?: string; pinned?: boolean; archived?: boolean };
export type LanSessionMeta = { pinned?: boolean; archived?: boolean; manualTitle?: boolean };
export type LanMeta = {
  projectMeta: Record<string, LanProjectMeta>;
  sessionMeta: Record<string, LanSessionMeta>;
};
/** Where a Host keeps names, pins and archives. */
export type LanOrganizationStore = { read(): LanMeta; patch(entry: LanOrganizationPatch): void };

/** Same normalization as the renderer's sidebar preferences, keyed by path. */
export function normalizeProjectKey(path: string): string {
  return projectPathKey(path) ?? "";
}
