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
 * Presentation only. The page, the fold state and the "load more" step are
 * computed elsewhere; the header actions (sort menu, new temporary session)
 * belong to the surrounding sidebar and arrive as `actions`, so this section
 * owns no toolbar behavior of its own.
 */
export function SidebarRecentSessionsSection({
  label,
  emptyLabel,
  collapsed,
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
        {actions}
      </div>
      {/*
        A folded section renders no body at all, so its rows are neither read
        out nor reachable by Tab. The header above stays, which is what makes
        the section one click away again.
      */}
      {collapsed ? null : (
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
