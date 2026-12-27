const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Format the session's most recent update as a localized relative time or date. */
export function formatSessionLastReplyDate(
  value: string | undefined,
  now = new Date(),
  locale?: string,
  justNow?: string,
): string {
  if (!value) return "";

  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "";

  const delta = timestamp - now.getTime();
  const magnitude = Math.abs(delta);

  try {
    const formatter = new Intl.RelativeTimeFormat(locale || undefined, {
      numeric: "auto",
    });
    if (magnitude < MINUTE_MS) {
      return justNow ?? formatter.format(0, "second");
    }
    if (magnitude < HOUR_MS) {
      return formatter.format(Math.round(delta / MINUTE_MS), "minute");
    }
    if (magnitude < DAY_MS) {
      return formatter.format(Math.round(delta / HOUR_MS), "hour");
    }
    const replyDate = new Date(timestamp);
    const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    const replyDay = Date.UTC(
      replyDate.getFullYear(),
      replyDate.getMonth(),
      replyDate.getDate(),
    );
    const daysAgo = Math.round((today - replyDay) / DAY_MS);
    if (daysAgo >= 0 && daysAgo <= 7) {
      return formatter.format(-daysAgo, "day");
    }

    return new Intl.DateTimeFormat(locale || undefined, {
      month: "short",
      day: "numeric",
    }).format(replyDate);
  } catch {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
    }).format(new Date(timestamp));
  }
}
