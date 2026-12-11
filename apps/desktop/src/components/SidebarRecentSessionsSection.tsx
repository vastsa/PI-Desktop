import type {
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from "react";
import { IconChevronDown } from "./icons";
import { cx } from "./ui";

/**
 * The sidebar's Recent sessions section: the fold header and the paged list
 * (issues #2714, #2706 / #2811).
 *
 * Presentation only. The page, the fold state, and the permission that allows
 * folding at all are computed elsewhere; the header actions (sort menu, new
 * temporary session) belong to the surrounding sidebar and arrive as `actions`,
 * so this section owns no toolbar behavior of its own.
 *
 * A section that may not fold renders a plain caption instead of a disclosure
 * and always renders its rows: a folded list with no control to unfold it would
 * hide sessions with no way back.
 */
export function SidebarRecentSessionsSection({
  label,
  emptyLabel,
  collapsed,
  foldable = true,
  onToggleCollapsed,
  rows,
  nextPageCount,
  loadMoreLabel,
  onLoadMore,
  actions,
  fill = false,
  onOpenSectionMenu,
  onBodyScroll,
}: {
  /** Section caption, already localized by the caller. */
  label: string;
  emptyLabel: string;
  collapsed: boolean;
  /** Settings permission: without it the heading is a plain caption. */
  foldable?: boolean;
  onToggleCollapsed: () => void;
  /** This page's rows, or `null` when there is nothing to list. */
  rows: ReactNode;
  nextPageCount: number;
  /** Localized "load more" copy for the rows still waiting. */
  loadMoreLabel: ReactNode;
  onLoadMore: () => void;
  /** Header actions owned by the surrounding sidebar. */
  actions?: ReactNode;
  /** Keep the section filling a sidebar that has no project groups below. */
  fill?: boolean;
  onOpenSectionMenu?: (event: ReactMouseEvent<HTMLElement>) => void;
  onBodyScroll?: () => void;
}) {
  const openMenu = (event: ReactMouseEvent<HTMLElement>) => {
    if (!onOpenSectionMenu) return;
    event.preventDefault();
    event.stopPropagation();
    onOpenSectionMenu(event);
  };
  return (
    <section
      className={cx("sidebar-standalone-sessions", fill && "is-fill")}
      aria-labelledby="sidebar-standalone-sessions-label"
      data-sidebar-session-section="temporary"
    >
      <div
        className="sidebar-list-toolbar sidebar-list-toolbar-secondary"
        data-sidebar-section="sessions"
        onContextMenu={openMenu}
        onPointerDown={(event: ReactPointerEvent<HTMLDivElement>) => {
          // Keep native drag/text selection from eating the secondary click path.
          if (event.button === 2) event.preventDefault();
        }}
      >
        {foldable ? (
          <button
            type="button"
            className="sidebar-list-disclosure"
            data-action="toggle-recent-sessions-collapse"
            aria-expanded={!collapsed}
            onClick={onToggleCollapsed}
          >
            <IconChevronDown
              size={12}
              aria-hidden
              className={`sidebar-disclosure-icon ${collapsed ? "collapsed" : ""}`}
            />
            <span id="sidebar-standalone-sessions-label" className="sidebar-list-label">
              {label}
            </span>
          </button>
        ) : (
          /* No fold permission: same caption, no chevron, not a control. */
          <span className="sidebar-list-disclosure is-static">
            <span id="sidebar-standalone-sessions-label" className="sidebar-list-label">
              {label}
            </span>
          </span>
        )}
        {actions}
      </div>
      {/*
        A folded section renders no body at all, so its rows are neither read
        out nor reachable by Tab. The header above stays, which is what makes
        the section one click away again.
      */}
      {foldable && collapsed ? null : (
        <div
          className="sidebar-session-group-body standalone"
          onScroll={onBodyScroll}
          onContextMenu={(event) => {
            if ((event.target as Element).closest?.("[data-sidebar-session-row]")) return;
            openMenu(event);
          }}
        >
          {rows === null ? (
            <div className="sidebar-session-empty">{emptyLabel}</div>
          ) : (
            <>
              {rows}
              {nextPageCount > 0 ? (
                <button
                  type="button"
                  className="sidebar-load-more"
                  data-action="recent-sessions-load-more"
                  onClick={onLoadMore}
                >
                  {loadMoreLabel}
                </button>
              ) : null}
            </>
          )}
        </div>
      )}
    </section>
  );
}
