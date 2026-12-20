/** Rows the Recent sessions list shows before the first Load more. */
export const RECENT_SESSIONS_INITIAL_COUNT = 7;
/** Rows each Load more click appends to the Recent sessions list. */
export const RECENT_SESSIONS_PAGE_SIZE = 10;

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
 * moves; other empty sessions keep their updated-time order.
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

export function getVisibleRecentSessions<T>(
  sessions: readonly T[],
  limit: number,
): { visibleSessions: T[]; nextPageCount: number } {
  const visibleSessions = sessions.slice(0, Math.max(0, limit));
  const hidden = sessions.length - visibleSessions.length;
  return {
    visibleSessions,
    nextPageCount: Math.min(hidden, RECENT_SESSIONS_PAGE_SIZE),
  };
}

export function nextRecentSessionsLimit(limit: number): number {
  return limit + RECENT_SESSIONS_PAGE_SIZE;
}
