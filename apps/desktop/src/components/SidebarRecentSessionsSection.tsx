import { useEffect, useRef } from "react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  RECENT_LIST_HEIGHT_DEFAULT,
  RECENT_LIST_HEIGHT_MAX,
  RECENT_LIST_HEIGHT_MIN,
  RECENT_LIST_HEIGHT_STEP,
} from "../lib/sidebar-recent-layout";
import { IconChevronDown } from "./icons";
import { cx } from "./ui";

/**
 * The sidebar's Recent sessions section: a fold header, a list whose height
 * the user drags (and the app remembers), and rows that keep loading while
 * the list's end is in view.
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
  listHeight = RECENT_LIST_HEIGHT_DEFAULT,
  onResize,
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
  /** Rendered rows, or `null` when there is nothing to list. */
  rows: ReactNode;
  nextPageCount: number;
  /** Localized "load more" copy for the rows still waiting. */
  loadMoreLabel: ReactNode;
  onLoadMore: () => void;
  /** Remembered list height in CSS pixels. */
  listHeight?: number;
  /** Live drag reports `commit=false`; the release reports `commit=true`. */
  onResize?: (height: number, commit: boolean) => void;
  /** Header actions owned by the surrounding sidebar. */
  actions?: ReactNode;
  /** Keep the section filling a sidebar that has no project groups below. */
  fill?: boolean;
  onOpenSectionMenu?: (event: ReactMouseEvent<HTMLElement>) => void;
  onBodyScroll?: () => void;
}) {
  const { t } = useTranslation();
  const bodyRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const stopDragRef = useRef<(() => void) | null>(null);
  const resizable = !fill && !collapsed && rows !== null && onResize !== undefined;

  // A drag interrupted by an unmount still releases its listeners and flag.
  useEffect(() => () => stopDragRef.current?.(), []);

  // The list loads its next step whenever its end is visible. A fresh
  // observer per step reports the current intersection immediately, so a
  // list taller than its rows keeps filling without a scroll.
  useEffect(() => {
    const root = bodyRef.current;
    const target = moreRef.current;
    if (!root || !target || nextPageCount <= 0 || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        onLoadMore();
      }
    }, { root, threshold: 0.5 });
    observer.observe(target);
    return () => observer.disconnect();
  }, [nextPageCount, onLoadMore, rows]);

  const openMenu = (event: ReactMouseEvent<HTMLElement>) => {
    if (!onOpenSectionMenu) return;
    event.preventDefault();
    event.stopPropagation();
    onOpenSectionMenu(event);
  };

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const body = bodyRef.current;
    if (event.button !== 0 || !body || !onResize) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const startY = event.clientY;
    // Start from what is painted: the flex layout may hold the list below
    // its remembered height on a short window.
    const startHeight = body.getBoundingClientRect().height;
    let latest = startHeight;
    handle.setPointerCapture(event.pointerId);
    document.documentElement.dataset.sidebarRecentResizing = "true";
    const move = (moveEvent: PointerEvent) => {
      latest = Math.min(
        RECENT_LIST_HEIGHT_MAX,
        Math.max(RECENT_LIST_HEIGHT_MIN, startHeight + moveEvent.clientY - startY),
      );
      onResize(latest, false);
    };
    const release = () => {
      stopDragRef.current = null;
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
      delete document.documentElement.dataset.sidebarRecentResizing;
    };
    const end = () => {
      release();
      onResize(latest, true);
    };
    stopDragRef.current = release;
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  };

  const resizeByKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!onResize) return;
    const step = event.key === "ArrowUp" ? -RECENT_LIST_HEIGHT_STEP
      : event.key === "ArrowDown" ? RECENT_LIST_HEIGHT_STEP
        : 0;
    if (event.key === "Home" || event.key === "Enter") {
      event.preventDefault();
      onResize(RECENT_LIST_HEIGHT_DEFAULT, true);
      return;
    }
    if (!step) return;
    event.preventDefault();
    const painted = bodyRef.current?.getBoundingClientRect().height ?? listHeight;
    onResize(painted + step, true);
  };

  return (
    <section
      className={cx("sidebar-standalone-sessions", fill && "is-fill", collapsed && "is-collapsed")}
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
          <span id="sidebar-standalone-sessions-label" className="sidebar-list-label">
            {label}
          </span>
          <IconChevronDown
            size={12}
            aria-hidden
            className={`sidebar-disclosure-icon ${collapsed ? "collapsed" : ""}`}
          />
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
          ref={bodyRef}
          className="sidebar-session-group-body standalone"
          style={fill ? undefined : { maxHeight: listHeight }}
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
                  ref={moreRef}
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
      {resizable ? (
        <div
          className="sidebar-recent-resizer"
          role="separator"
          aria-orientation="horizontal"
          aria-label={t("nav.resizeRecentSessions")}
          aria-valuemin={RECENT_LIST_HEIGHT_MIN}
          aria-valuemax={RECENT_LIST_HEIGHT_MAX}
          aria-valuenow={Math.round(listHeight)}
          tabIndex={0}
          data-action="resize-recent-sessions"
          onPointerDown={startResize}
          onDoubleClick={() => onResize?.(RECENT_LIST_HEIGHT_DEFAULT, true)}
          onKeyDown={resizeByKey}
        />
      ) : null}
    </section>
  );
}
