/**
 * History rules for sidebar plugin pages (`placement: "sidebar"` views).
 *
 * A plugin page is a route like the marketplace, except that the view it
 * shows can disappear: the plugin is disabled, uninstalled, loses its view
 * grant, or is not active in the project the user switched to. These pure
 * functions keep the back / forward history from ever reopening such a page.
 */

/** The route that shows a sidebar plugin view. */
export const PLUGIN_VIEW_PAGE = "pluginView";

type NavEntryLike = { page: string; sessionId?: string; pluginViewRef?: string };

/**
 * Whether a sidebar view ref is still offered. A predicate rather than a set,
 * so plain history steps never consult the plugin view list.
 */
export type PluginPageLive = (ref: string) => boolean;

/** Whether an entry can still be shown; only plugin pages can go stale. */
export function navEntryLive(entry: NavEntryLike, isLive: PluginPageLive): boolean {
  return entry.page !== PLUGIN_VIEW_PAGE || (!!entry.pluginViewRef && isLive(entry.pluginViewRef));
}

/** Whether two history entries name the same destination. */
export function sameNavEntry(a: NavEntryLike | undefined, b: NavEntryLike | undefined): boolean {
  return !!a && !!b && a.page === b.page && a.sessionId === b.sessionId &&
    a.pluginViewRef === b.pluginViewRef;
}

/**
 * Drop history entries whose plugin page is gone.
 *
 * Stale entries before and after the current one are removed. A stale current
 * entry is replaced by `fallback` (the conversation the user returns to) so
 * the index keeps naming the page on screen. Neighbors that became identical
 * collapse into one, so going back never lands on the page already shown.
 */
export function pruneNavStack<T extends NavEntryLike>(
  stack: readonly T[],
  index: number,
  isLive: PluginPageLive,
  fallback: T,
): { stack: T[]; index: number } {
  if (stack.length === 0) return { stack: [fallback], index: 0 };
  const current = Math.min(Math.max(index, 0), stack.length - 1);
  const next: T[] = [];
  let nextIndex = 0;
  stack.forEach((entry, position) => {
    const kept = navEntryLive(entry, isLive) ? entry : position === current ? fallback : null;
    if (!kept) return;
    if (!sameNavEntry(next[next.length - 1], kept)) next.push(kept);
    if (position <= current) nextIndex = next.length - 1;
  });
  return { stack: next, index: nextIndex };
}

/**
 * The index back (`-1`) or forward (`1`) from `index`, skipping stale plugin
 * pages, or `null` when nothing live lies in that direction.
 */
export function resolveStep(
  stack: readonly NavEntryLike[],
  index: number,
  direction: -1 | 1,
  isLive: PluginPageLive,
): number | null {
  for (let next = index + direction; next >= 0 && next < stack.length; next += direction) {
    if (navEntryLive(stack[next], isLive)) return next;
  }
  return null;
}
