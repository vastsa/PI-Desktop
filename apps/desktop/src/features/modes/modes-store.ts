import { create } from "zustand";
import { isModeRunOpen, type ModeCatalog, type ModeRun } from "@pi-desktop/shared";

/**
 * Mode catalog and per-session run state (ADR mode-definitions).
 *
 * Kept out of the central app store: the catalog is pushed by Electron main
 * and the runs by host-core, and nothing else in the renderer writes them.
 * Ordering rules live here so every writer (load, event, control result)
 * goes through the same stale-result guard.
 */
type ModesState = {
  catalog: ModeCatalog | null;
  runs: Record<string, ModeRun[]>;
};

export const useModesStore = create<ModesState>(() => ({ catalog: null, runs: {} }));

let catalogEvents = 0;
const latestRead = new Map<string, object>();
// Keep revisions even after a close so late action replies cannot resurrect a panel.
const revisions = new Map<string, Map<string, number>>();

/** True when `next` may replace `current` for the same session. */
export function runSupersedes(current: ModeRun | null | undefined, next: ModeRun | null): boolean {
  if (!current || !next) return true;
  if (current.id !== next.id) return true;
  return next.revision >= current.revision;
}

export function setModeCatalog(catalog: ModeCatalog): void {
  catalogEvents += 1;
  useModesStore.setState({ catalog });
}

/** Load the catalog; a push that lands while the request is in flight wins. */
export async function loadModeCatalog(read: () => Promise<ModeCatalog | null>): Promise<void> {
  const seen = catalogEvents;
  const catalog = await read();
  if (catalog && seen === catalogEvents) useModesStore.setState({ catalog });
}

export function applyModeRun(sessionId: string, run: ModeRun | null): { closed: boolean } {
  if (!run || run.sessionId !== sessionId) return { closed: false };
  const known = revisions.get(sessionId) ?? new Map<string, number>();
  if (run.revision < (known.get(run.id) ?? 0)) return { closed: false };
  known.set(run.id, run.revision);
  revisions.set(sessionId, known);
  const current = useModesStore.getState().runs[sessionId] ?? [];
  const open = isModeRunOpen(run.state);
  const index = current.findIndex((row) => row.id === run.id);
  // A parent and its nested runs can share a mode, but remain distinct runs.
  const next = current.filter((row) => row.id !== run.id &&
    (!open || row.modeId !== run.modeId || row.parentRunId || run.parentRunId || row.nestedKind || run.nestedKind));
  if (open) next.splice(index < 0 ? next.length : index, 0, run);
  useModesStore.setState((state) => ({ runs: { ...state.runs, [sessionId]: next } }));
  return { closed: index >= 0 && !open };
}

/** Reconcile the list per id: a push for Plan must not hide a sibling Goal
 * from an in-flight load. Closed pushes win over older listed revisions. */
export async function loadModeRun(sessionId: string, read: (id: string) => Promise<ModeRun[]>): Promise<void> {
  const token = {};
  latestRead.set(sessionId, token);
  const seen = new Map(revisions.get(sessionId));
  const listed = await read(sessionId);
  if (latestRead.get(sessionId) !== token) return;
  const known = revisions.get(sessionId) ?? new Map<string, number>();
  const current = useModesStore.getState().runs[sessionId] ?? [];
  const next = new Map(current.filter((row) => seen.get(row.id) !== known.get(row.id)).map((row) => [row.id, row]));
  for (const run of listed) {
    if (run.sessionId !== sessionId || !isModeRunOpen(run.state) || run.revision < (known.get(run.id) ?? 0)) continue;
    known.set(run.id, run.revision);
    next.set(run.id, run);
  }
  revisions.set(sessionId, known);
  useModesStore.setState((state) => ({ runs: { ...state.runs, [sessionId]: [...next.values()] } }));
}

export function sessionModeRun(sessionId: string | null | undefined): ModeRun | null {
  return sessionId ? useModesStore.getState().runs[sessionId]?.[0] ?? null : null;
}

export function openModeRun(sessionId: string | null | undefined): ModeRun | null {
  const run = sessionModeRun(sessionId);
  return run && isModeRunOpen(run.state) ? run : null;
}

/** A pending decision locks only the source session's history mutations. */
export function historyMutationDecision(
  sessionId: string | null | undefined,
  state = useModesStore.getState(),
): NonNullable<ModeRun["workflowDecision"]>["kind"] | undefined {
  return sessionId
    ? state.runs[sessionId]?.find((run) => run.workflowDecision)?.workflowDecision?.kind
    : undefined;
}

export function useHistoryMutationDecision(sessionId: string | null | undefined) {
  return useModesStore((state) => historyMutationDecision(sessionId, state));
}
