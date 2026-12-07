import type { ModeRun } from "@pi-desktop/shared";
import { useAppStore } from "../../stores/app-store";
import { modesApi } from "./modes-api";
import { applyModeRun, loadModeCatalog, loadModeRun, setModeCatalog, useModesStore } from "./modes-store";

/**
 * Wiring between the mode IPC events and the modes store.
 *
 * A run that ends (finished or stopped) moves the session to the mode's
 * `returnTo` in host-core, so the session list is read again to show it.
 */
export function applyRunUpdate(sessionId: string, run: ModeRun | null): void {
  if (!run) {
    void refreshModeRun(sessionId).catch((error) => console.warn("[modes] run load failed", error));
    return;
  }
  const rows = useModesStore.getState().runs[sessionId] ?? [];
  const prior = rows.find((row) => row.id === run.id);
  const siblingChanged = rows.some((row) => row.id !== run.id && row.modeId !== run.modeId) &&
    (!prior || (prior.state === "paused" && run.state === "running"));
  const { closed } = applyModeRun(sessionId, run);
  // A handoff can revise or close the sibling in the same Host transaction.
  if (siblingChanged) void refreshModeRun(sessionId).catch((error) => console.warn("[modes] handoff refresh failed", error));
  if (closed) void useAppStore.getState().refreshSessions().catch(() => undefined);
}

export function refreshModeCatalog(): Promise<void> {
  return loadModeCatalog(modesApi.catalog);
}

/** Read one session's run; remote sessions have no staged runs (v1). */
export function refreshModeRun(sessionId: string): Promise<void> {
  if (sessionId.startsWith("remote:")) return Promise.resolve();
  return loadModeRun(sessionId, modesApi.listOpen);
}

/** Load the catalog once and follow both mode events until disposed. */
export function startModesSync(): () => void {
  const offCatalog = modesApi.onCatalogChanged(setModeCatalog);
  const offRuns = modesApi.onRunChanged((event) => applyRunUpdate(event.sessionId, event.run));
  void refreshModeCatalog().catch((error: unknown) => {
    console.warn("[modes] catalog load failed", error);
  });
  return () => {
    offCatalog();
    offRuns();
  };
}
