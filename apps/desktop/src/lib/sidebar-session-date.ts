const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Format the session's most recent update as a fine-to-coarse relative time
 * ("just now", "5 minutes ago", "3 hours ago", "yesterday") and as a calendar
 * date after a week. Without a `justNow` label, the sub-minute band falls
 * through to "1 minute ago" (#3230).
 */
export function formatSessionLastReplyDate(
  value: string | undefined,
  now = new Date(),
  locale?: string,
  justNow = "",
): string {
  if (!value) return "";

  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "";

  const elapsed = now.getTime() - timestamp;
  if (elapsed < MINUTE_MS && justNow) return justNow;

  try {
    const relative = new Intl.RelativeTimeFormat(locale || undefined, {
      numeric: "auto",
    });
    if (elapsed < HOUR_MS) {
      return relative.format(-Math.max(1, Math.round(elapsed / MINUTE_MS)), "minute");
    }
    if (elapsed < DAY_MS) {
      return relative.format(-Math.max(1, Math.round(elapsed / HOUR_MS)), "hour");
    }

    // A day and beyond counts calendar days, so "yesterday" stays true to the
    // wall clock instead of a rolling 24-hour window.
    const date = new Date(timestamp);
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    const replyDay = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
    const daysAgo = Math.round((today - replyDay) / DAY_MS);
    if (daysAgo >= 1 && daysAgo <= 7) {
      return relative.format(-daysAgo, "day");
    }

    return new Intl.DateTimeFormat(locale || undefined, {
      month: "short",
      day: "numeric",
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
    }).format(new Date(timestamp));
  }
}
