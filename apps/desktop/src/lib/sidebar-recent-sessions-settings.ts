/** Released page size: 10 recent sessions per page. */
export const DEFAULT_RECENT_SESSIONS_PAGE_SIZE = 10;
/** Below three rows a page is not a page; the list fits on screen anyway. */
export const MIN_RECENT_SESSIONS_PAGE_SIZE = 3;
/** Above fifty rows "load more" stops being a control the user can reach. */
export const MAX_RECENT_SESSIONS_PAGE_SIZE = 50;
/** Presets offered by Settings; any integer in 3..50 still reads correctly. */
export const RECENT_SESSIONS_PAGE_SIZE_CHOICES = [5, 10, 15, 20, 30, 50] as const;

/**
 * Rows shown per page. Absent, non-numeric, non-finite, or out-of-range values
 * read as the default; an in-range fractional value rounds to an integer.
 */
export function resolveRecentSessionsPageSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_RECENT_SESSIONS_PAGE_SIZE;
  }
  const whole = Math.round(value);
  if (whole < MIN_RECENT_SESSIONS_PAGE_SIZE || whole > MAX_RECENT_SESSIONS_PAGE_SIZE) {
    return DEFAULT_RECENT_SESSIONS_PAGE_SIZE;
  }
  return whole;
}

export function normalizeRecentSessionsPreferences(value: unknown) {
  const size = value && typeof value === "object" && "recentSessionsPageSize" in value
    ? value.recentSessionsPageSize
    : undefined;
  return { recentSessionsPageSize: resolveRecentSessionsPageSize(size) };
}
