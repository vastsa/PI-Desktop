import type { AppSettings } from "@pi-desktop/shared";

/** Whether reasoning that is no longer being generated folds itself. */
export function resolveAutoCollapseThinking(
  settings: AppSettings | undefined,
): boolean {
  return settings?.autoCollapseThinking !== false;
}
