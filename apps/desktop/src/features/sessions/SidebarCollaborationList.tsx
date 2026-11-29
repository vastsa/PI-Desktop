import { useId, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { SessionSummary } from "@pi-desktop/shared";
import { IconChevronDown, IconChevronRight, IconCircleAlert, IconShield } from "../../components/icons";
import { TooltipButton } from "../../components/ui";
import {
  collaborationAttention, projectSessionCollaborationSidebarRows,
  type CollaborationAttention, type SidebarCollaborationIndex,
} from "../../lib/session-collaboration-sidebar";
import { useAppStore } from "../../stores/app-store";

type RowProps = {
  activeId: string | null;
  renderRow: (session: SessionSummary, attention?: CollaborationAttention) => ReactNode;
  title: (title: string) => string;
  onOpen: (id: string) => void;
};

export function SidebarCollaborationList({ sessions, index, ...rows }: RowProps & {
  sessions: SessionSummary[];
  index: SidebarCollaborationIndex;
}) {
  if (!index.size) return sessions.map((session) => rows.renderRow(session));
  return projectSessionCollaborationSidebarRows(sessions, index).map(({ session, children }) => children.length
    ? <CollaborationGroup key={session.id} parent={session} workers={children} index={index} {...rows} />
    : rows.renderRow(session));
}

function CollaborationGroup({ parent, workers, index, activeId, title, renderRow, onOpen }: RowProps & {
  parent: SessionSummary;
  workers: SessionSummary[];
  index: SidebarCollaborationIndex;
}) {
  const { t } = useTranslation();
  const bodyId = useId();
  const pending = useAppStore((s) => s.pendingPermissions);
  const running = useAppStore((s) => s.runningSessions);
  const activeMember = activeId === parent.id || workers.some((worker) => worker.id === activeId) ? activeId : null;
  const [expandedByUser, setExpandedByUser] = useState(false);
  const [foldedMember, setFoldedMember] = useState<string | null>(null);
  // A manual fold applies to this selection only. Returning to the same worker reveals it again.
  if (foldedMember !== null && foldedMember !== activeMember) setFoldedMember(null);
  const expanded = expandedByUser || (activeMember !== null && activeMember !== foldedMember);
  const children = workers.map((worker) => ({
    worker, attention: collaborationAttention(index.get(worker.id)?.status, Boolean(pending[worker.id]?.length), Boolean(running[worker.id])),
  }));
  const groupName = `${t("sessionCollaboration.createdSessions")} (${workers.length})`;
  const toggle = t(expanded ? "taskDock.collapse" : "taskDock.expand", { label: `${title(parent.title)} · ${groupName}` });
  const attentionLabel = (status: CollaborationAttention) => t(status === "failed" ? "sessionCollaboration.statusFailed" : "sessionCollaboration.statusPermission");

  return (
    <div className="sidebar-collaboration-group" data-collaboration-group={parent.id}>
      {renderRow(parent)}
      <div className="sidebar-collaboration-summary">
        <TooltipButton type="button" className="sidebar-collaboration-toggle" tooltip={toggle}
          aria-expanded={expanded} aria-controls={bodyId} aria-describedby={`${bodyId}-counts`}
          onClick={() => {
            setExpandedByUser(!expanded);
            setFoldedMember(expanded ? activeMember : null);
          }}>
          {expanded ? <IconChevronDown size={12} aria-hidden /> : <IconChevronRight size={12} aria-hidden />}
          <span>{groupName}</span>
        </TooltipButton>
        <span id={`${bodyId}-counts`} className="sidebar-collaboration-counts">
          {(["failed", "permission"] as const).map((status) => {
            const count = children.filter((child) => child.attention === status).length;
            return count > 0 && <span key={status} className="sidebar-collaboration-count" data-attention={status}>
              {status === "failed" ? <IconCircleAlert size={12} aria-hidden /> : <IconShield size={12} aria-hidden />}
              {attentionLabel(status)}: {count}
            </span>;
          })}
        </span>
      </div>
      <div id={bodyId} className="sidebar-collaboration-workers" role="group" aria-label={groupName} hidden={!expanded}>
        {expanded && children.map(({ worker, attention }) => renderRow(worker, attention))}
      </div>
      {!expanded && children.map(({ worker, attention }) => {
        if (!attention) return null;
        const name = title(worker.title);
        const label = `${t("sessionCollaboration.openSession", { name })} · ${attentionLabel(attention)}`;
        return <TooltipButton key={worker.id} type="button" className="sidebar-collaboration-shortcut" data-attention={attention}
          tooltip={label} onClick={() => { setFoldedMember(null); onOpen(worker.id); }}>
          {attention === "failed" ? <IconCircleAlert size={12} aria-hidden /> : <IconShield size={12} aria-hidden />}
          <span>{name} · {attentionLabel(attention)}</span>
        </TooltipButton>;
      })}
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
