import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { SessionSummary } from "@pi-desktop/shared";
import { IconChevronDown, IconChevronRight, IconCircleAlert, IconShield } from "../../components/icons";
import { navigateSidebarMenuRows } from "../../components/SidebarMenuPanel";
import { AnchoredMenu } from "../../components/settings/AnchoredMenu";
import { Button, TooltipButton } from "../../components/ui";
import {
  collaborationAttention,
  type SidebarSessionFamily,
  type CollaborationAttention,
  type SidebarCollaborationIndex,
} from "../../lib/session-collaboration-sidebar";
import { useAppStore } from "../../stores/app-store";

export type CollaborationRowParts = {
  attention?: CollaborationAttention;
  hasRunningWorker?: boolean;
};

const CreatorControls = createContext<{ counts: ReactNode; disclosure: ReactNode } | null>(null);

export function CreatorControl({ slot }: { slot: "counts" | "disclosure" }) {
  return useContext(CreatorControls)?.[slot] ?? null;
}

type RowProps = {
  activeId: string | null;
  renderRow: (session: SessionSummary, parts?: CollaborationRowParts) => ReactNode;
  title: (title: string) => string;
  onOpen: (id: string) => void;
};

export function SidebarCollaborationList({
  families,
  index,
  ...rows
}: RowProps & { families: SidebarSessionFamily[]; index: SidebarCollaborationIndex }) {
  return families.map(({ session, children }) =>
    children.length
      ? <CollaborationGroup key={session.id} parent={session} workers={children} index={index} {...rows} />
      : rows.renderRow(session),
  );
}

function AttentionCount({
  status,
  workers,
  creator,
  title,
  onOpen,
}: Pick<RowProps, "title" | "onOpen"> & {
  status: CollaborationAttention;
  workers: SessionSummary[];
  creator: string;
}) {
  const { t } = useTranslation();
  const [choosing, setChoosing] = useState(false);
  const [restoreFocus, setRestoreFocus] = useState(true);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const first = workers[0];
  const multiple = workers.length > 1;
  const workerIds = workers.map(({ id }) => id).join("\u0000");
  useEffect(() => { setChoosing(false); }, [workerIds]);

  if (!first) return null;
  const label = `${t(status === "failed" ? "sessionCollaboration.statusFailed" : "sessionCollaboration.statusPermission")}: ${workers.length}`;
  const openLabel = (worker: SessionSummary) =>
    t("sessionCollaboration.openSession", { name: title(worker.title) });
  const targetLabel = multiple ? `${creator} · ${label}` : `${label} · ${openLabel(first)}`;
  const Icon = status === "failed" ? IconCircleAlert : IconShield;

  return (
    <AnchoredMenu
      className="sidebar-collaboration-attention"
      open={choosing && multiple}
      restoreFocus={restoreFocus}
      onClose={() => { setRestoreFocus(true); setChoosing(false); }}
      role="menu"
      label={targetLabel}
      align="end"
      anchorRef={triggerRef}
      menuClassName="sidebar-row-menu sidebar-collaboration-picker"
      onMenuKeyDown={(event) => {
        if (event.key === "Tab") {
          // Resume native tab order at the row instead of at the portaled menu.
          setRestoreFocus(false);
          triggerRef.current?.focus({ preventScroll: true });
          setChoosing(false);
        } else navigateSidebarMenuRows(event);
      }}
      trigger={() => (
        <TooltipButton ref={triggerRef}
          type="button"
          className="sidebar-collaboration-count"
          data-attention={status}
          tooltip={targetLabel}
          aria-haspopup={multiple ? "menu" : undefined}
          aria-expanded={multiple ? choosing : undefined}
          onClick={() => { setRestoreFocus(true); if (multiple) setChoosing(!choosing); else onOpen(first.id); }}
        >
          <Icon size={13} aria-hidden />{workers.length}
        </TooltipButton>
      )}
    >
      {workers.map((worker) => (
        <Button
          key={worker.id}
          type="button"
          variant="ghost"
          size="sm"
          role="menuitem"
          tabIndex={-1}
          aria-label={openLabel(worker)}
          onClick={() => { setRestoreFocus(false); setChoosing(false); onOpen(worker.id); }}
        >
          <span className="sidebar-menu-label">{title(worker.title)}</span>
        </Button>
      ))}
    </AnchoredMenu>
  );
}

function CollaborationGroup({
  parent,
  workers,
  index,
  activeId,
  title,
  renderRow,
  onOpen,
}: RowProps & { parent: SessionSummary; workers: SessionSummary[]; index: SidebarCollaborationIndex }) {
  const { t } = useTranslation();
  const bodyId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const pending = useAppStore((s) => s.pendingPermissions);
  const running = useAppStore((s) => s.runningSessions);
  const activeMember =
    activeId === parent.id || workers.some((worker) => worker.id === activeId) ? activeId : null;
  const [expandedByUser, setExpandedByUser] = useState(false);
  const [foldedMember, setFoldedMember] = useState<string | null>(null);

  // A manual fold applies to this selection only. Returning to the same worker reveals it again.
  if (foldedMember !== null && foldedMember !== activeMember) setFoldedMember(null);
  const expanded = expandedByUser || (activeMember !== null && activeMember !== foldedMember);
  const selectedWorker = activeMember !== parent.id ? activeMember : null;
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!expanded || !selectedWorker || !list) return;
    const row = list.querySelector(`[data-sidebar-session-row="${CSS.escape(selectedWorker)}"]`);
    if (!row) return;
    const listBox = list.getBoundingClientRect();
    const rowBox = row.getBoundingClientRect();
    if (rowBox.top < listBox.top) list.scrollTop += rowBox.top - listBox.top;
    else if (rowBox.bottom > listBox.bottom) list.scrollTop += rowBox.bottom - listBox.bottom;
  }, [expanded, selectedWorker]);
  const children = workers.map((worker) => ({
    worker,
    attention: collaborationAttention(
      index.get(worker.id)?.status,
      Boolean(pending[worker.id]?.length),
      Boolean(running[worker.id]),
    ),
  }));
  const hasRunningWorker = children.some(({ worker, attention }) => running[worker.id] && attention !== "permission");
  const groupName = `${title(parent.title)} · ${t("sessionCollaboration.createdSessions")} (${workers.length})`;
  const toggle = t(expanded ? "taskDock.collapse" : "taskDock.expand", { label: groupName });
  const counts = (["failed", "permission"] as const).map((status) => {
    const affected = children
      .filter((child) => child.attention === status)
      .map((child) => child.worker);
    return (
      <AttentionCount
        key={status}
        status={status}
        workers={affected}
        creator={title(parent.title)}
        title={title}
        onOpen={(id) => { setFoldedMember(null); onOpen(id); }}
      />
    );
  });
  const disclosure = (
    <TooltipButton
      type="button"
      className="sidebar-collaboration-toggle"
      tooltip={toggle}
      aria-expanded={expanded}
      aria-controls={bodyId}
      onClick={() => {
        setExpandedByUser(!expanded);
        setFoldedMember(expanded ? activeMember : null);
      }}
    >
      {expanded ? <IconChevronDown size={14} aria-hidden /> : <IconChevronRight size={14} aria-hidden />}
    </TooltipButton>
  );

  return (
    <div className="sidebar-collaboration-group" data-collaboration-group={parent.id}>
      <CreatorControls.Provider value={{ counts, disclosure }}>
        {renderRow(parent, { hasRunningWorker })}
      </CreatorControls.Provider>
      <div ref={listRef} id={bodyId} className="sidebar-collaboration-workers" role="group" aria-label={groupName} hidden={!expanded}>
        {expanded && children.map(({ worker, attention }) => renderRow(worker, { attention }))}
      </div>
    </div>
  );
}

/** Grouped range selections must not include workers hidden behind disclosures. */
export function visibleCollaborationSessionOrder(target: Element): string[] | undefined {
  const sidebar = target.closest(".sidebar");
  if (!sidebar?.querySelector("[data-collaboration-group]")) return undefined;
  const rows = sidebar.querySelectorAll<HTMLElement>("[data-sidebar-session-row]");
  const visible = Array.from(rows).filter((row) => !row.closest("[inert], [hidden]"));
  return [...new Set(visible.flatMap((row) => row.dataset.sidebarSessionRow ?? []))];
}
