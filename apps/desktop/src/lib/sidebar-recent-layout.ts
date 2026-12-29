/**
 * Renderer-local layout of the sidebar's Recent sessions section: the list
 * height the user dragged to and whether the section is folded. Like the
 * sidebar width, this is per-device view state, so it lives in localStorage
 * and never reaches host settings.
 */
export const SIDEBAR_RECENT_LAYOUT_KEY = "pi.desktop.sidebarRecentSessions";

/** Five compact 28px rows, their four 1px gaps and the 2px label inset. */
export const RECENT_LIST_HEIGHT_DEFAULT = 146;
/** Two rows stay visible so the handle never swallows the list. */
export const RECENT_LIST_HEIGHT_MIN = 59;
/** The surrounding flex layout still shrinks the list to fit the sidebar. */
export const RECENT_LIST_HEIGHT_MAX = 1600;
/** One row plus its gap: the keyboard step of the resize handle. */
export const RECENT_LIST_HEIGHT_STEP = 29;

export type SidebarRecentLayout = { height: number; collapsed: boolean };

export function clampRecentListHeight(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return RECENT_LIST_HEIGHT_DEFAULT;
  return Math.round(Math.min(RECENT_LIST_HEIGHT_MAX, Math.max(RECENT_LIST_HEIGHT_MIN, value)));
}

export function normalizeSidebarRecentLayout(raw: unknown): SidebarRecentLayout {
  const value = raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : {};
  return {
    height: clampRecentListHeight(value.height),
    collapsed: value.collapsed === true,
  };
}

function storage(): Storage | null {
  try {
    return "localStorage" in globalThis ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function loadSidebarRecentLayout(): SidebarRecentLayout {
  try {
    const text = storage()?.getItem(SIDEBAR_RECENT_LAYOUT_KEY);
    return normalizeSidebarRecentLayout(text ? JSON.parse(text) : undefined);
  } catch {
    return normalizeSidebarRecentLayout(undefined);
  }
}

export function saveSidebarRecentLayout(value: SidebarRecentLayout): void {
  try {
    storage()?.setItem(SIDEBAR_RECENT_LAYOUT_KEY, JSON.stringify(normalizeSidebarRecentLayout(value)));
  } catch {
    // Layout memory is best effort and must never block the sidebar.
  }
}
