import {
  createContext, memo, useContext, useLayoutEffect, useRef,
  type DragEvent, type MouseEvent, type ReactNode, type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import type { SessionWorktreeSummary } from "@pi-desktop/shared";
import { CreatorControl } from "../features/sessions/SidebarCollaborationList";
import { WorktreeBadge } from "../features/worktree/WorktreeSidebarParts";
import { formatSessionLastReplyDate } from "../lib/sidebar-session-date";
import { sidebarRowStatus, type SidebarSessionStatus } from "../lib/sidebar-session-status";
import { useLiveSubagentsStore } from "../features/chat/subagents/live-subagents-store";
import { IconCheck, IconCircleAlert, IconMore, IconPin } from "./icons";
import { TooltipButton, cx } from "./ui";

export type SidebarRowActions = {
  beginSessionDrag: (event: DragEvent<HTMLDivElement>, id: string) => void;
  endSessionDrag: () => void;
  select: (event: MouseEvent, id: string, temporary: boolean) => void;
  contextMenu: (event: MouseEvent<HTMLDivElement>, id: string) => void;
  toggleMenu: (event: MouseEvent<HTMLButtonElement>, id: string) => void;
  scheduleSessionPrefetch: (id: string) => void;
  cancelSessionPrefetch: () => void;
  prefetchSession: (id: string) => Promise<unknown>;
  showSessionHoverCard: (id: string, target: HTMLElement, temporary: boolean) => void;
  scheduleSessionHoverCardHide: () => void;
};

const RowActions = createContext<RefObject<SidebarRowActions> | null>(null);

export function SidebarBody({ actions, children, onScroll }: {
  actions: SidebarRowActions;
  children: ReactNode;
  onScroll: () => void;
}) {
  const latest = useRef(actions);
  useLayoutEffect(() => { latest.current = actions; }, [actions]);
  return (
    <RowActions.Provider value={latest}>
      <div className="sidebar-body no-drag" onScroll={onScroll}>{children}</div>
    </RowActions.Provider>
  );
}

type RowProps = {
  id: string;
  title: string;
  active: boolean;
  selected: boolean;
  dragging: boolean;
  draggable: boolean;
  deleting: boolean;
  pinned: boolean;
  archived: boolean;
  temporary: boolean;
  recentProject: boolean;
  owningProject?: string;
  native: boolean;
  remote: boolean;
  remoteHostLabel?: string;
  branch?: string;
  worktreeStatus?: SessionWorktreeSummary["status"];
  setupStatus?: SessionWorktreeSummary["setupStatus"];
  status: SidebarSessionStatus | null;
  menuOpen: boolean;
  hovered: boolean;
  updatedAt?: string;
  today?: number;
  creator: boolean;
};

const statusLabels = {
  running: "nav.sessionRunning",
  selected: "nav.sessionSelected",
  completed: "nav.sessionCompleted",
  failed: "nav.sessionFailed",
  permission: "sessionCollaboration.statusPermission",
} as const;

export const SidebarSessionRow = memo(function SidebarSessionRow({
  id, title, active, selected, dragging, draggable, deleting, pinned, archived, temporary,
  recentProject, owningProject, native, remote, remoteHostLabel, branch, worktreeStatus,
  setupStatus, status, menuOpen, hovered, updatedAt, today, creator,
}: RowProps) {
  const { t, i18n } = useTranslation();
  const actions = useContext(RowActions);
  // Per-row subscription: only this session's own live subagents can paint
  // the running dot, so the row stays a memoized sibling of the others.
  const hasRunningSubagent = useLiveSubagentsStore((state) =>
    state.bySession[id]?.some((item) => item.status === "running") === true,
  );
  if (!actions) throw new Error("Sidebar session row requires a row provider");
  const visibleStatus = sidebarRowStatus(status, hasRunningSubagent);
  const statusLabel = visibleStatus ? t(statusLabels[visibleStatus]) : undefined;
  const menuLabel = t("nav.sessionActions", { defaultValue: "Session actions" });
  const lastReplyDate = updatedAt && today !== undefined
    ? formatSessionLastReplyDate(
        // `today` only gates the date slot; ages format against the live clock
        // so minute- and hour-level tiers stay accurate (#3230).
        updatedAt, new Date(), i18n.resolvedLanguage ?? i18n.language, t("notifications.justNow"),
      ) : "";
  return (
    <div
      className={`thread-item ${active ? "active" : ""} ${archived ? "archived" : ""} ${dragging ? "is-dragging" : ""} ${selected ? "selected" : ""} ${recentProject ? "recent-project-session" : ""}`}
      data-sidebar-session-row={id}
      draggable={draggable}
      onDragStart={event => {
        if (!draggable) event.preventDefault();
        else actions.current.beginSessionDrag(event, id);
      }}
      onDragEnd={() => actions.current.endSessionDrag()}
      onClick={event => {
        const target = event.target;
        if (!(target instanceof Element) || !event.currentTarget.contains(target) || target.closest("button, [data-action]")) return;
        actions.current.select(event, id, temporary);
      }}
      onContextMenu={event => {
        if (event.target instanceof Node && !event.currentTarget.contains(event.target)) return;
        event.preventDefault();
        event.stopPropagation();
        if (!deleting) actions.current.contextMenu(event, id);
      }}
    >
      {visibleStatus && (
        <span className={`thread-item-status ${visibleStatus}`} aria-label={statusLabel} title={statusLabel}>
          {visibleStatus === "completed" ? <IconCheck size={10} aria-hidden /> : null}
          {visibleStatus === "failed" ? <IconCircleAlert size={11} aria-hidden /> : null}
        </span>
      )}
      <button
        type="button"
        className="thread-item-main"
        onPointerEnter={() => actions.current.scheduleSessionPrefetch(id)}
        onPointerLeave={() => actions.current.cancelSessionPrefetch()}
        onFocus={event => {
          if (event.currentTarget.matches(":focus-visible")) void actions.current.prefetchSession(id).catch(() => undefined);
        }}
        onMouseEnter={event => actions.current.showSessionHoverCard(id, event.currentTarget, temporary)}
        onMouseLeave={() => actions.current.scheduleSessionHoverCardHide()}
        onFocusCapture={event => actions.current.showSessionHoverCard(id, event.currentTarget, temporary)}
        onBlur={() => actions.current.scheduleSessionHoverCardHide()}
        onClick={event => actions.current.select(event, id, temporary)}
        aria-current={active ? "page" : undefined}
        aria-describedby={hovered ? `session-hover-${id}` : undefined}
      >
        {pinned && <IconPin size={11} className="thread-item-pin" aria-hidden />}
        {native && <span className="thread-item-source" title={t("liveVoice.sessionSource.pi-native")}>Pi</span>}
        {remote && <span className="thread-item-source" title={remoteHostLabel}>{t("remote:remote")}</span>}
        {worktreeStatus && branch !== undefined && (
          <WorktreeBadge worktree={{ branch, status: worktreeStatus, setupStatus }} sessionId={id} />
        )}
        <span className="thread-item-title">{deleting ? t("nav.deletingTask", { title }) : title}</span>
      </button>
      {creator && <CreatorControl slot="counts" />}
      <div className={cx("thread-item-meta", menuOpen && "is-menu-open")}>
        {owningProject !== undefined && (
          <span className="thread-item-project" title={recentProject ? owningProject : undefined}>{owningProject}</span>
        )}
        {lastReplyDate && <span className="thread-item-last-reply">{lastReplyDate}</span>}
        <TooltipButton
          type="button"
          className="thread-item-more"
          data-action="session-menu"
          aria-disabled={deleting}
          tooltip={menuLabel}
          ariaLabel={menuLabel}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={event => {
            event.stopPropagation();
            if (!deleting) actions.current.toggleMenu(event, id);
          }}
        >
          <IconMore size={14} />
        </TooltipButton>
        {creator && <CreatorControl slot="disclosure" />}
      </div>
    </div>
  );
});
