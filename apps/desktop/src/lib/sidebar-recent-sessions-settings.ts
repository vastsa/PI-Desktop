/**
 * Sidebar "Recent sessions" preferences (issues #2714 and #2706 / #2811).
 *
 * The renderer read path and the main-process settings normalizer both go
 * through this module, so a persisted value — or one written by an older
 * client or a hand-edited settings file — reads the same on both sides.
 *
 * Normalization never throws. An unusable value falls back to the shipped
 * default instead of failing the settings read or blocking a save, because
 * these two fields are presentation preferences and must not take the rest of
 * the settings document down with them.
 */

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

/**
 * Whether the section may be folded at all. Only an explicit `false` takes the
 * fold control away: absent, unusable, or older values keep the released
 * behaviour, where the heading folds and unfolds the list.
 */
export function resolveRecentSessionsFoldable(value: unknown): boolean {
  return value !== false;
}

/**
 * Both persisted fields at once, for a settings normalizer. The renderer read
 * path (`lib/api.ts`) and the main-process normalizer
 * (`electron/main/runtime/provider-catalog.ts`) call this same function, so the
 * two sides cannot drift on range, rounding, or the fold permission.
 */
export function normalizeRecentSessionsPreferences(value: unknown): {
  recentSessionsPageSize: number;
  sidebarRecentSessionsFoldable: boolean;
} {
  const fields = (value && typeof value === "object" ? value : {}) as {
    recentSessionsPageSize?: unknown;
    sidebarRecentSessionsFoldable?: unknown;
  };
  return {
    recentSessionsPageSize: resolveRecentSessionsPageSize(fields.recentSessionsPageSize),
    sidebarRecentSessionsFoldable: resolveRecentSessionsFoldable(
      fields.sidebarRecentSessionsFoldable,
    ),
  };
}
