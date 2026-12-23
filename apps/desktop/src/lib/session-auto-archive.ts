import type { AppSettings } from "@pi-desktop/shared";

export const SESSION_AUTO_ARCHIVE_DAYS = [7, 14, 30] as const;

export function resolveSessionAutoArchiveDays(value: unknown): NonNullable<AppSettings["sessionAutoArchiveDays"]> | undefined {
  return SESSION_AUTO_ARCHIVE_DAYS.find(days => value === days);
}
