import {
  DEFAULT_RECENT_SESSIONS_PAGE_SIZE,
  resolveRecentSessionsPageSize,
} from "./sidebar-recent-sessions-settings.ts";

/** Page sizes count top-level sessions, regardless of disclosure state. */
export const RECENT_SESSIONS_PAGE_SIZE = DEFAULT_RECENT_SESSIONS_PAGE_SIZE;
export const RECENT_SESSIONS_INITIAL_COUNT = RECENT_SESSIONS_PAGE_SIZE;

interface RecentSessionLike {
  id: string;
  updatedAt?: string | null;
}

function recentTimestamp(value?: string | null): number {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

/**
 * Every listable session across projects and temporary chats, newest first.
 * Project sessions intentionally appear here as well as in their project
 * group so they stay reachable while the project is folded. Rows already
 * shown in the Pinned section are left out.
 *
 * `leadId` keeps the selected composing slot ahead of ordinary history while
 * a background append makes another row newer (#2405). Only that one row
 * moves: other empty sessions keep their updated-time order, so selecting a
 * row never reorders the rest of the list.
 */
export function selectRecentSessions<T extends RecentSessionLike>(
  sessions: readonly T[],
  excludedIds: ReadonlySet<string>,
  leadId?: string | null,
): T[] {
  const ordered = sessions
    .filter((session) => !excludedIds.has(session.id))
    .sort((a, b) => {
      const byRecent = recentTimestamp(b.updatedAt) - recentTimestamp(a.updatedAt);
      if (byRecent !== 0 && !Number.isNaN(byRecent)) return byRecent;
      return a.id.localeCompare(b.id);
    });
  if (!leadId) return ordered;
  const leadIndex = ordered.findIndex((session) => session.id === leadId);
  if (leadIndex <= 0) return ordered;
  const [lead] = ordered.splice(leadIndex, 1);
  ordered.unshift(lead);
  return ordered;
}

/**
 * The current page of recent sessions and how many rows "load more" adds.
 *
 * `pageSize` is the user's configured page size (issue #2714); it is resolved
 * through the same normalizer the settings read uses, so an out-of-range or
 * non-numeric value falls back to the released ten-row page instead of
 * changing the step.
 */
export function getVisibleRecentSessions<T>(
  sessions: readonly T[],
  limit: number,
  pageSize?: number,
): { visibleSessions: T[]; nextPageCount: number } {
  const page = resolveRecentSessionsPageSize(pageSize);
  const visibleSessions = sessions.slice(0, Math.max(0, limit));
  const hidden = sessions.length - visibleSessions.length;
  return {
    visibleSessions,
    nextPageCount: Math.min(hidden, page),
  };
}

export function nextRecentSessionsLimit(limit: number, pageSize?: number): number {
  return limit + resolveRecentSessionsPageSize(pageSize);
}
