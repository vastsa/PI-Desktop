import { resolveSessionAutoArchiveDays } from "../../lib/session-auto-archive";
import type { SessionMeta } from "../../lib/sidebar-preferences";
import type { AppState } from "../app-state";
import type { StoreAccess } from "./types";

const SCAN_INTERVAL_MS = 10 * 60_000;

function activityTime(value: unknown): number {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN;
}

type ArchiveState = Pick<AppState, "sessions" | "sessionMeta" | "activeSessionId" | "selectingSessionId" |
  "runningSessions" | "pendingPermissions" | "pendingAsks" | "queuedPrompts" | "pendingPlans">;

export function selectAutoArchiveSessionIds(
  state: ArchiveState, now: number, days: 7 | 14 | 30, runningSessionIds?: readonly string[],
): Set<string> {
  const cutoff = now - days * 86_400_000;
  const running = new Set(runningSessionIds);
  const ids = new Set<string>();
  for (const { id, updatedAt, messageCount, scheduledRun } of state.sessions) {
    const meta = state.sessionMeta[id];
    if (!id || scheduledRun || !Number.isSafeInteger(messageCount) || messageCount <= 0 || meta?.archived || meta?.pinned) continue;
    if (id === state.activeSessionId || id === state.selectingSessionId || running.has(id) || state.runningSessions[id]) continue;
    if (state.pendingPermissions[id]?.length || state.pendingAsks[id]?.length || state.queuedPrompts[id]?.length || state.pendingPlans[id]) continue;
    const activity = activityTime(updatedAt);
    if (activity < cutoff && activity > (meta?.autoArchiveExemptThrough ?? -Infinity)) ids.add(id);
  }
  return ids;
}

export function createSessionArchiveActions(
  { get, set }: StoreAccess,
  persist: (get: StoreAccess["get"]) => void,
): Pick<AppState, "archiveSession" | "restoreSession" | "toggleSessionArchived" | "scanSessionAutoArchive"> {
  let lastScan: { at: number; days: number } | undefined;

  function apply(ids: Set<string>, action: "archive" | "restore" | "auto") {
    if (!ids.size) return;
    const archived = action !== "restore";
    set(state => {
      const sessionMeta = { ...state.sessionMeta };
      for (const id of ids) {
        const meta: SessionMeta = { ...sessionMeta[id], archived };
        if (archived) delete meta.autoArchiveExemptThrough;
        if (!archived && meta.autoArchived) {
          const activity = state.sessions.find(session => session.id === id)?.updatedAt;
          const timestamp = activityTime(activity);
          meta.autoArchiveExemptThrough = Number.isFinite(timestamp) ? timestamp : Date.now();
        }
        if (action === "auto") meta.autoArchived = true;
        else delete meta.autoArchived;
        sessionMeta[id] = meta;
      }
      const sessions = state.sessions.map(session => ids.has(session.id) ? { ...session, archived } : session);
      return { sessionMeta, sessions };
    });
    persist(get);
  }

  return {
    archiveSession: id => { if (id) apply(new Set([id]), "archive"); },
    restoreSession: id => { if (id) apply(new Set([id]), "restore"); },
    toggleSessionArchived: id => {
      if (id) apply(new Set([id]), get().sessionMeta[id]?.archived ? "restore" : "archive");
    },
    scanSessionAutoArchive: ({ force, runningSessionIds } = {}) => {
      const state = get();
      const days = resolveSessionAutoArchiveDays(state.settings?.sessionAutoArchiveDays);
      if (!state.ready || !state.healthOk || !days) {
        lastScan = undefined;
        return;
      }
      const now = Date.now();
      if (!force && lastScan?.days === days && now >= lastScan.at && now - lastScan.at < SCAN_INTERVAL_MS) return;
      lastScan = { at: now, days };
      apply(selectAutoArchiveSessionIds(state, now, days, runningSessionIds), "auto");
    },
  };
}
